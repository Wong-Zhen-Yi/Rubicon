// Rubicon OBS Studio Suite backend:
//   - Persistent Scene Collections (with undo/redo + standard OBS Studio JSON import/export)
//   - Broadcast Profiles (video canvas/FPS, hardware/software encoder, multi-destination streaming, replay buffer)
//   - Real FFmpeg Live Broadcast Ingest (RTMP/RTMPS, SRT, Local Rubicon Live HLS, Simultaneous Recording)
//   - Recordings & Replay Vault (auto-probe, thumbnail extraction, FFmpeg remux/transcode to MP4/MKV/WebM/GIF)
//   - Assets manager & SSE live sync for multi-tab and Stream Deck remote control
//
// Operates strictly inside <dataDir>/studio-obs/. Never reads or leaks private media libraries.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config, HwAccel } from './config.ts';
import { encoderOrder, SOFTWARE, type EncoderAdapter } from './encoders.ts';
import { resolveBinary, run, type FFmpeg } from './ffmpeg.ts';

export const OBS_TRANSITIONS = [
  'cut',
  'fade',
  'slide_left',
  'slide_right',
  'slide_up',
  'slide_down',
  'wipe_left',
  'wipe_right',
  'zoom',
  'luma_dissolve',
] as const;
export type ObsTransitionType = (typeof OBS_TRANSITIONS)[number];

export const OBS_SOURCE_TYPES = [
  'screen',
  'camera',
  'audio_input',
  'media',
  'image',
  'text',
  'color',
  'clock',
  'browser',
  'slideshow',
] as const;
export type ObsSourceType = (typeof OBS_SOURCE_TYPES)[number];

export const OBS_FILTER_TYPES = [
  'chroma_key',
  'color_grade',
  'lut_preset',
  'blur',
  'vignette',
  'scroll',
  'gain',
  'noise_gate',
  'compressor',
  'eq_3band',
  'highpass',
] as const;
export type ObsFilterType = (typeof OBS_FILTER_TYPES)[number];

export const OBS_RECORD_FORMATS = ['mp4', 'mkv', 'webm', 'gif'] as const;
export type ObsRecordFormat = (typeof OBS_RECORD_FORMATS)[number];

export interface ObsTransform {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  borderRadius: number;
  cropTop: number;
  cropRight: number;
  cropBottom: number;
  cropLeft: number;
  flipX: boolean;
  flipY: boolean;
  fitMode: 'contain' | 'cover' | 'stretch' | 'none';
}

export interface ObsFilter {
  id: string;
  type: ObsFilterType;
  name: string;
  enabled: boolean;
  params: Record<string, any>;
}

export interface ObsSource {
  id: string;
  name: string;
  type: ObsSourceType;
  visible: boolean;
  locked: boolean;
  muted: boolean;
  solo?: boolean;
  volume: number; // 0..2 (1.0 = 0 dB)
  pan: number; // -1..1
  monitor: 'off' | 'monitor_only' | 'monitor_and_output';
  transform: ObsTransform;
  filters: ObsFilter[];
  settings: Record<string, any>;
}

export interface ObsScene {
  id: string;
  name: string;
  hotkey?: string;
  background?: string;
  sources: ObsSource[];
}

export interface ObsSceneCollection {
  id: string;
  name: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  activeSceneId: string;
  previewSceneId: string;
  transition: {
    type: ObsTransitionType;
    durationMs: number;
  };
  scenes: ObsScene[];
}

export interface ObsStreamDestination {
  id: string;
  name: string;
  service: 'twitch' | 'youtube' | 'kick' | 'custom_rtmp' | 'srt';
  url: string;
  key: string;
  enabled: boolean;
}

export interface ObsStreamDestinationPublic {
  id: string;
  name: string;
  service: 'twitch' | 'youtube' | 'kick' | 'custom_rtmp' | 'srt';
  url: string;
  hasKey: boolean;
  keyHint: string;
  enabled: boolean;
}

export interface ObsProfile {
  id: string;
  name: string;
  builtIn?: boolean;
  updatedAt: number;
  video: {
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
  };
  output: {
    encoder: 'auto' | HwAccel;
    rateControl: 'cbr' | 'vbr' | 'crf';
    videoBitrateKbps: number;
    crf: number;
    keyframeIntervalSec: number;
    preset: 'ultrafast' | 'veryfast' | 'fast' | 'medium';
    recordFormat: 'mp4' | 'mkv' | 'webm';
    autoRemuxToMp4: boolean;
    filenamePattern: string;
    replayBufferEnabled: boolean;
    replayBufferSec: number;
    localHlsEnabled: boolean;
  };
  audio: {
    sampleRate: 44100 | 48000;
    channels: 1 | 2;
    bitrateKbps: number;
  };
  streamDestinations: ObsStreamDestination[];
  hotkeys: Record<string, string>;
}

export interface ObsProfilePublic extends Omit<ObsProfile, 'streamDestinations'> {
  streamDestinations: ObsStreamDestinationPublic[];
}

export interface ObsLowerThird {
  id: string;
  title: string;
  subtitle: string;
  accent: string;
  position: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
  durationSec: number;
}

export interface ObsSoundPad {
  id: string;
  name: string;
  color: string;
  kind: 'synth' | 'asset';
  synthPreset?: 'chime' | 'applause' | 'drumroll' | 'alert' | 'swoosh' | 'bell' | 'fanfare' | 'pop';
  assetName?: string;
  volume: number;
}

export interface ObsWorkspaceState {
  activeCollectionId: string;
  activeProfileId: string;
  studioMode: boolean;
  safeZones: boolean;
  snapGuides: boolean;
  lowerThirds: ObsLowerThird[];
  activeLowerThirdId: string | null;
  soundboard: ObsSoundPad[];
}

export interface ObsRecording {
  id: string;
  name: string;
  filename: string;
  kind: 'recording' | 'replay' | 'remux';
  format: string;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  createdAt: number;
  hasThumb: boolean;
  url: string;
  thumbUrl: string | null;
}

export interface ObsAsset {
  name: string;
  originalName: string;
  kind: 'image' | 'video' | 'audio';
  bytes: number;
  createdAt: number;
  url: string;
}

export interface ObsBroadcastStats {
  active: boolean;
  sessionId: string | null;
  mode: 'stream' | 'record' | 'both' | null;
  startedAt: number | null;
  uptimeSec: number;
  encoder: string | null;
  targets: string[];
  localHlsUrl: string | null;
  bytesIn: number;
  chunksIn: number;
  fps: number | null;
  bitrateKbps: number | null;
  speed: string | null;
  droppedFrames: number;
  recordingFilename: string | null;
  error: string | null;
}

export interface ObsStudioEvent {
  type: 'collection' | 'profile' | 'state' | 'broadcast' | 'recording' | 'asset' | 'command';
  at: number;
  payload: Record<string, any>;
}

export interface ObsCommand {
  action:
    | 'switch_scene'
    | 'preview_scene'
    | 'transition'
    | 'toggle_studio_mode'
    | 'toggle_source_visible'
    | 'toggle_source_mute'
    | 'save_replay'
    | 'toggle_record'
    | 'toggle_stream'
    | 'trigger_lower_third'
    | 'clear_lower_third'
    | 'play_sfx';
  sceneId?: string;
  sourceId?: string;
  lowerThirdId?: string;
  padId?: string;
  transitionType?: ObsTransitionType;
  durationMs?: number;
}

interface ActiveBroadcastSession {
  id: string;
  mode: 'stream' | 'record' | 'both';
  startedAt: number;
  encoder: string;
  targets: string[];
  localHls: boolean;
  recordingPath: string | null;
  recordingFilename: string | null;
  recordingFormat: string | null;
  child: ChildProcess;
  bytesIn: number;
  chunksIn: number;
  fps: number | null;
  bitrateKbps: number | null;
  speed: string | null;
  droppedFrames: number;
  error: string | null;
  stderrTail: string;
  exited: Promise<number | null>;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SAFE_FILE_RE = /^[a-zA-Z0-9._-]{1,140}$/;

function uid(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

function clamp(n: number, lo: number, hi: number): number {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

export function defaultTransform(partial: Partial<ObsTransform> = {}): ObsTransform {
  return {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    opacity: 1,
    borderRadius: 0,
    cropTop: 0,
    cropRight: 0,
    cropBottom: 0,
    cropLeft: 0,
    flipX: false,
    flipY: false,
    fitMode: 'contain',
    ...partial,
  };
}

function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.length <= 4) return '••••';
  return `••••${k.slice(-4)}`;
}

export function maskProfile(profile: ObsProfile): ObsProfilePublic {
  return {
    ...profile,
    streamDestinations: profile.streamDestinations.map((d) => ({
      id: d.id,
      name: d.name,
      service: d.service,
      url: d.url,
      hasKey: Boolean(d.key && d.key.trim()),
      keyHint: maskKey(d.key),
      enabled: d.enabled,
    })),
  };
}

export function createStarterCollection(name = 'Broadcast Suite', template: 'default' | 'minimal' | 'podcast' | 'gaming' = 'default'): ObsSceneCollection {
  const now = Date.now();
  const mainId = uid('scn');
  const startId = uid('scn');
  const chatId = uid('scn');
  const brbId = uid('scn');
  const endId = uid('scn');

  if (template === 'minimal') {
    return {
      id: uid('col'),
      name,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      activeSceneId: mainId,
      previewSceneId: mainId,
      transition: { type: 'fade', durationMs: 300 },
      scenes: [
        {
          id: mainId,
          name: 'Main Scene',
          hotkey: '1',
          background: '#0d111a',
          sources: [
            {
              id: uid('src'),
              name: 'Display Capture',
              type: 'screen',
              visible: true,
              locked: false,
              muted: false,
              volume: 1,
              pan: 0,
              monitor: 'off',
              transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080 }),
              filters: [],
              settings: { cursor: true, audio: true },
            },
            {
              id: uid('src'),
              name: 'Microphone',
              type: 'audio_input',
              visible: true,
              locked: false,
              muted: false,
              volume: 1,
              pan: 0,
              monitor: 'off',
              transform: defaultTransform({ width: 0, height: 0 }),
              filters: [
                { id: uid('flt'), type: 'highpass', name: 'Rumble Filter (80 Hz)', enabled: true, params: { frequency: 80 } },
                { id: uid('flt'), type: 'compressor', name: 'Voice Compressor', enabled: true, params: { threshold: -18, ratio: 4, attack: 0.005, release: 0.15 } },
              ],
              settings: { echoCancellation: false, noiseSuppression: true, autoGainControl: false },
            },
          ],
        },
      ],
    };
  }

  const accent = template === 'gaming' ? '#ff6b6b' : template === 'podcast' ? '#7bb8ff' : '#f2b544';
  const mainSources: ObsSource[] = [
    {
      id: uid('src'),
      name: 'Studio Backdrop',
      type: 'color',
      visible: true,
      locked: true,
      muted: true,
      volume: 1,
      pan: 0,
      monitor: 'off',
      transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080 }),
      filters: [],
      settings: { color: '#111622', color2: '#1d2538', gradient: true, angle: 135 },
    },
    {
      id: uid('src'),
      name: template === 'podcast' ? 'Host Camera' : 'Display / Window',
      type: template === 'podcast' ? 'camera' : 'screen',
      visible: true,
      locked: false,
      muted: false,
      volume: 0.85,
      pan: 0,
      monitor: 'off',
      transform: template === 'podcast'
        ? defaultTransform({ x: 60, y: 90, width: 880, height: 880, borderRadius: 24, fitMode: 'cover' })
        : defaultTransform({ x: 0, y: 0, width: 1920, height: 1080, fitMode: 'contain' }),
      filters: [],
      settings: { cursor: true, audio: true },
    },
    {
      id: uid('src'),
      name: template === 'podcast' ? 'Guest Camera' : 'Facecam PiP',
      type: 'camera',
      visible: true,
      locked: false,
      muted: true,
      volume: 1,
      pan: 0,
      monitor: 'off',
      transform: template === 'podcast'
        ? defaultTransform({ x: 980, y: 90, width: 880, height: 880, borderRadius: 24, fitMode: 'cover' })
        : defaultTransform({ x: 1460, y: 690, width: 400, height: 300, borderRadius: 22, fitMode: 'cover' }),
      filters: [],
      settings: { borderColor: accent, borderWidth: 3 },
    },
    {
      id: uid('src'),
      name: 'Microphone',
      type: 'audio_input',
      visible: true,
      locked: false,
      muted: false,
      volume: 1,
      pan: 0,
      monitor: 'off',
      transform: defaultTransform({ width: 0, height: 0 }),
      filters: [
        { id: uid('flt'), type: 'highpass', name: 'High-Pass (80 Hz)', enabled: true, params: { frequency: 80 } },
        { id: uid('flt'), type: 'compressor', name: 'Broadcast Voice Comp', enabled: true, params: { threshold: -18, ratio: 4, attack: 0.005, release: 0.14 } },
      ],
      settings: { echoCancellation: false, noiseSuppression: true, autoGainControl: false },
    },
    {
      id: uid('src'),
      name: 'Live Clock Badge',
      type: 'clock',
      visible: true,
      locked: false,
      muted: true,
      volume: 1,
      pan: 0,
      monitor: 'off',
      transform: defaultTransform({ x: 1650, y: 36, width: 220, height: 56, borderRadius: 12 }),
      filters: [],
      settings: {
        mode: 'clock',
        format24: true,
        showSeconds: true,
        label: 'LIVE',
        color: '#ebe6da',
        bgColor: 'rgba(20,24,35,0.82)',
        accentColor: accent,
        fontSize: 26,
      },
    },
  ];

  return {
    id: uid('col'),
    name,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    activeSceneId: mainId,
    previewSceneId: startId,
    transition: { type: 'fade', durationMs: 320 },
    scenes: [
      { id: mainId, name: 'Main Studio', hotkey: '1', background: '#111622', sources: mainSources },
      {
        id: startId,
        name: 'Starting Soon',
        hotkey: '2',
        background: '#111622',
        sources: [
          {
            id: uid('src'),
            name: 'Intro Backdrop',
            type: 'color',
            visible: true,
            locked: true,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080 }),
            filters: [],
            settings: { color: '#131929', color2: '#231f38', gradient: true, angle: 120 },
          },
          {
            id: uid('src'),
            name: 'Starting Headline',
            type: 'text',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 310, y: 310, width: 1300, height: 180 }),
            filters: [],
            settings: {
              text: 'STREAM STARTING SOON',
              subtitle: 'Rubicon Broadcast Studio · Grab a drink, we go live shortly',
              fontFamily: 'Bahnschrift, system-ui, sans-serif',
              fontSize: 84,
              color: '#ebe6da',
              accentColor: accent,
              bgColor: 'transparent',
              align: 'center',
              shadow: true,
              marqueeSpeed: 0,
            },
          },
          {
            id: uid('src'),
            name: 'Countdown Timer',
            type: 'clock',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 740, y: 540, width: 440, height: 130, borderRadius: 20 }),
            filters: [],
            settings: {
              mode: 'countdown',
              countdownSec: 300,
              label: 'GOING LIVE IN',
              color: '#ebe6da',
              bgColor: 'rgba(20,24,35,0.86)',
              accentColor: accent,
              fontSize: 58,
            },
          },
        ],
      },
      {
        id: chatId,
        name: 'Just Chatting',
        hotkey: '3',
        background: '#111622',
        sources: [
          {
            id: uid('src'),
            name: 'Full Camera',
            type: 'camera',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080, fitMode: 'cover' }),
            filters: [],
            settings: {},
          },
          {
            id: uid('src'),
            name: 'Host Lower Third',
            type: 'text',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 64, y: 900, width: 640, height: 112, borderRadius: 12 }),
            filters: [],
            settings: {
              text: 'RUBICON LIVE',
              subtitle: 'Interactive Q&A & Studio Session',
              fontFamily: 'Bahnschrift, system-ui, sans-serif',
              fontSize: 38,
              color: '#ebe6da',
              accentColor: accent,
              bgColor: 'rgba(20,24,35,0.88)',
              align: 'left',
              shadow: true,
              lowerThird: true,
            },
          },
        ],
      },
      {
        id: brbId,
        name: 'Be Right Back',
        hotkey: '4',
        background: '#111622',
        sources: [
          {
            id: uid('src'),
            name: 'BRB Backdrop',
            type: 'color',
            visible: true,
            locked: true,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080 }),
            filters: [],
            settings: { color: '#141823', color2: '#262030', gradient: true, angle: 45 },
          },
          {
            id: uid('src'),
            name: 'BRB Banner',
            type: 'text',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 360, y: 420, width: 1200, height: 220 }),
            filters: [],
            settings: {
              text: 'BE RIGHT BACK',
              subtitle: 'Short intermission — stay tuned',
              fontFamily: 'Bahnschrift, system-ui, sans-serif',
              fontSize: 88,
              color: '#ebe6da',
              accentColor: accent,
              bgColor: 'transparent',
              align: 'center',
              shadow: true,
            },
          },
        ],
      },
      {
        id: endId,
        name: 'Ending',
        hotkey: '5',
        background: '#111622',
        sources: [
          {
            id: uid('src'),
            name: 'Outro Backdrop',
            type: 'color',
            visible: true,
            locked: true,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 0, y: 0, width: 1920, height: 1080 }),
            filters: [],
            settings: { color: '#121622', color2: '#1b2638', gradient: true, angle: 160 },
          },
          {
            id: uid('src'),
            name: 'Outro Text',
            type: 'text',
            visible: true,
            locked: false,
            muted: true,
            volume: 1,
            pan: 0,
            monitor: 'off',
            transform: defaultTransform({ x: 320, y: 420, width: 1280, height: 220 }),
            filters: [],
            settings: {
              text: 'THANKS FOR WATCHING',
              subtitle: 'Recorded & produced with Rubicon OBS Suite',
              fontFamily: 'Bahnschrift, system-ui, sans-serif',
              fontSize: 78,
              color: '#ebe6da',
              accentColor: accent,
              bgColor: 'transparent',
              align: 'center',
              shadow: true,
            },
          },
        ],
      },
    ],
  };
}

function defaultProfiles(): ObsProfile[] {
  const now = Date.now();
  const baseHotkeys = {
    startStopStream: 'Ctrl+Shift+L',
    startStopRecord: 'Ctrl+Shift+R',
    pauseRecord: 'Ctrl+Shift+P',
    saveReplay: 'Ctrl+Shift+S',
    transition: 'Space',
    toggleStudioMode: 'Ctrl+Shift+M',
    muteMic: 'Ctrl+M',
  };
  return [
    {
      id: 'prof_1080p60',
      name: '1080p60 Broadcast',
      builtIn: true,
      updatedAt: now,
      video: { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 },
      output: {
        encoder: 'auto',
        rateControl: 'cbr',
        videoBitrateKbps: 6000,
        crf: 20,
        keyframeIntervalSec: 2,
        preset: 'veryfast',
        recordFormat: 'mp4',
        autoRemuxToMp4: true,
        filenamePattern: 'Rubicon_%Y-%m-%d_%H-%M-%S',
        replayBufferEnabled: true,
        replayBufferSec: 30,
        localHlsEnabled: true,
      },
      audio: { sampleRate: 48000, channels: 2, bitrateKbps: 192 },
      streamDestinations: [],
      hotkeys: { ...baseHotkeys },
    },
    {
      id: 'prof_1080p30',
      name: '1080p30 Balanced',
      builtIn: true,
      updatedAt: now,
      video: { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 30 },
      output: {
        encoder: 'auto',
        rateControl: 'cbr',
        videoBitrateKbps: 4500,
        crf: 22,
        keyframeIntervalSec: 2,
        preset: 'veryfast',
        recordFormat: 'mp4',
        autoRemuxToMp4: true,
        filenamePattern: 'Rubicon_%Y-%m-%d_%H-%M-%S',
        replayBufferEnabled: true,
        replayBufferSec: 30,
        localHlsEnabled: true,
      },
      audio: { sampleRate: 48000, channels: 2, bitrateKbps: 160 },
      streamDestinations: [],
      hotkeys: { ...baseHotkeys },
    },
    {
      id: 'prof_4k30',
      name: '4K30 Local Master',
      builtIn: true,
      updatedAt: now,
      video: { baseWidth: 3840, baseHeight: 2160, outputWidth: 3840, outputHeight: 2160, fps: 30 },
      output: {
        encoder: 'auto',
        rateControl: 'vbr',
        videoBitrateKbps: 18000,
        crf: 18,
        keyframeIntervalSec: 2,
        preset: 'fast',
        recordFormat: 'mkv',
        autoRemuxToMp4: false,
        filenamePattern: 'Master4K_%Y-%m-%d_%H-%M-%S',
        replayBufferEnabled: false,
        replayBufferSec: 20,
        localHlsEnabled: false,
      },
      audio: { sampleRate: 48000, channels: 2, bitrateKbps: 256 },
      streamDestinations: [],
      hotkeys: { ...baseHotkeys },
    },
    {
      id: 'prof_vertical',
      name: 'Vertical 1080×1920 (Shorts/Reels)',
      builtIn: true,
      updatedAt: now,
      video: { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920, fps: 60 },
      output: {
        encoder: 'auto',
        rateControl: 'cbr',
        videoBitrateKbps: 6000,
        crf: 20,
        keyframeIntervalSec: 2,
        preset: 'veryfast',
        recordFormat: 'mp4',
        autoRemuxToMp4: true,
        filenamePattern: 'Vertical_%Y-%m-%d_%H-%M-%S',
        replayBufferEnabled: true,
        replayBufferSec: 30,
        localHlsEnabled: true,
      },
      audio: { sampleRate: 48000, channels: 2, bitrateKbps: 192 },
      streamDestinations: [],
      hotkeys: { ...baseHotkeys },
    },
    {
      id: 'prof_720p60',
      name: '720p60 Low Latency',
      builtIn: true,
      updatedAt: now,
      video: { baseWidth: 1280, baseHeight: 720, outputWidth: 1280, outputHeight: 720, fps: 60 },
      output: {
        encoder: 'auto',
        rateControl: 'cbr',
        videoBitrateKbps: 3500,
        crf: 23,
        keyframeIntervalSec: 2,
        preset: 'ultrafast',
        recordFormat: 'mp4',
        autoRemuxToMp4: true,
        filenamePattern: 'Stream720_%Y-%m-%d_%H-%M-%S',
        replayBufferEnabled: true,
        replayBufferSec: 45,
        localHlsEnabled: true,
      },
      audio: { sampleRate: 48000, channels: 2, bitrateKbps: 128 },
      streamDestinations: [],
      hotkeys: { ...baseHotkeys },
    },
  ];
}

function defaultLowerThirds(): ObsLowerThird[] {
  return [
    { id: 'lt_host', title: 'Host Name', subtitle: 'Live from Rubicon Broadcast Studio', accent: '#f2b544', position: 'bottom-left', durationSec: 8 },
    { id: 'lt_topic', title: 'Current Topic', subtitle: 'Deep-dive demo & live Q&A', accent: '#7bb8ff', position: 'bottom-left', durationSec: 10 },
    { id: 'lt_break', title: 'Up Next', subtitle: 'Stick around — more coming right up', accent: '#8fd6a8', position: 'bottom-right', durationSec: 7 },
  ];
}

function defaultSoundboard(): ObsSoundPad[] {
  return [
    { id: 'sfx_chime', name: 'Studio Chime', color: '#f2b544', kind: 'synth', synthPreset: 'chime', volume: 0.75 },
    { id: 'sfx_alert', name: 'Alert Ping', color: '#7bb8ff', kind: 'synth', synthPreset: 'alert', volume: 0.7 },
    { id: 'sfx_applause', name: 'Applause', color: '#8fd6a8', kind: 'synth', synthPreset: 'applause', volume: 0.65 },
    { id: 'sfx_drumroll', name: 'Drumroll', color: '#ff8a7a', kind: 'synth', synthPreset: 'drumroll', volume: 0.7 },
    { id: 'sfx_swoosh', name: 'Transition Whoosh', color: '#c59cff', kind: 'synth', synthPreset: 'swoosh', volume: 0.7 },
    { id: 'sfx_fanfare', name: 'Success Fanfare', color: '#6ee7b7', kind: 'synth', synthPreset: 'fanfare', volume: 0.75 },
  ];
}

function formatFilenamePattern(pattern: string, ext: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const raw = (pattern || 'Rubicon_%Y-%m-%d_%H-%M-%S')
    .replace(/%Y/g, String(now.getFullYear()))
    .replace(/%m/g, pad(now.getMonth() + 1))
    .replace(/%d/g, pad(now.getDate()))
    .replace(/%H/g, pad(now.getHours()))
    .replace(/%M/g, pad(now.getMinutes()))
    .replace(/%S/g, pad(now.getSeconds()))
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 96);
  const base = raw || `Rubicon_${Date.now()}`;
  return `${base}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
}

/** Validate stream destination URL (rtmp, rtmps, srt). Rejects shell/ffmpeg protocol tricks. */
export function validateStreamUrl(url: string): string {
  const trimmed = url.trim();
  if (!/^(rtmps?|srt):\/\/[a-zA-Z0-9._:@\-/?&=+%#]+$/.test(trimmed)) {
    throw new Error('Stream URL must start with rtmp://, rtmps://, or srt:// and contain no spaces or unsafe characters.');
  }
  return trimmed;
}

/** Map an OBS Studio standard JSON collection into a Rubicon OBS Scene Collection. */
export function importObsStudioJson(raw: any): ObsSceneCollection {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sources)) {
    throw new Error('Not a valid OBS Studio scene collection JSON (missing "sources" array).');
  }
  const byName = new Map<string, any>();
  for (const src of raw.sources) {
    if (src && typeof src.name === 'string') byName.set(src.name, src);
  }
  const mapSourceType = (obsId: string): ObsSourceType => {
    const id = String(obsId || '').toLowerCase();
    if (id.includes('monitor') || id.includes('display') || id.includes('window') || id.includes('xshm') || id.includes('pipewire')) return 'screen';
    if (id.includes('dshow') || id.includes('v4l2') || id.includes('av_capture') || id.includes('video_capture')) return 'camera';
    if (id.includes('wasapi') || id.includes('pulse') || id.includes('coreaudio') || id.includes('alsa') || id.includes('audio')) return 'audio_input';
    if (id.includes('ffmpeg') || id.includes('vlc') || id.includes('media')) return 'media';
    if (id.includes('slideshow')) return 'slideshow';
    if (id.includes('image')) return 'image';
    if (id.includes('text')) return 'text';
    if (id.includes('browser')) return 'browser';
    return 'color';
  };

  const sceneEntries = raw.sources.filter((s: any) => s && s.id === 'scene');
  if (!sceneEntries.length) {
    throw new Error('OBS Studio JSON does not contain any scenes.');
  }

  const scenes: ObsScene[] = sceneEntries.map((scn: any, idx: number) => {
    const items = Array.isArray(scn.settings?.items) ? scn.settings.items : [];
    const sources: ObsSource[] = items.map((item: any) => {
      const ref = byName.get(item.name) ?? {};
      const type = mapSourceType(ref.id);
      const pos = item.pos ?? {};
      const bounds = item.bounds ?? {};
      const scale = item.scale ?? {};
      const w = bounds.x > 0 ? bounds.x : Math.round(1920 * (scale.x || 1));
      const h = bounds.y > 0 ? bounds.y : Math.round(1080 * (scale.y || 1));
      const settings: Record<string, any> = {};
      if (type === 'text') {
        settings.text = String(ref.settings?.text ?? item.name ?? 'Text');
        settings.fontSize = Number(ref.settings?.font?.size ?? 48);
        settings.color = '#ebe6da';
      } else if (type === 'color') {
        const c = Number(ref.settings?.color ?? 0xff222838);
        const r = c & 0xff;
        const g = (c >> 8) & 0xff;
        const b = (c >> 16) & 0xff;
        settings.color = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      } else if (type === 'browser') {
        settings.url = String(ref.settings?.url ?? '');
      }
      return {
        id: uid('src'),
        name: String(item.name || ref.name || 'Source'),
        type,
        visible: item.visible !== false,
        locked: Boolean(item.locked),
        muted: Boolean(ref.muted),
        volume: typeof ref.volume === 'number' ? clamp(ref.volume, 0, 2) : 1,
        pan: 0,
        monitor: 'off',
        transform: defaultTransform({
          x: Math.round(Number(pos.x) || 0),
          y: Math.round(Number(pos.y) || 0),
          width: clamp(Math.round(w), 16, 7680),
          height: clamp(Math.round(h), 16, 4320),
          rotation: Number(item.rot) || 0,
          cropTop: Number(item.crop_top) || 0,
          cropRight: Number(item.crop_right) || 0,
          cropBottom: Number(item.crop_bottom) || 0,
          cropLeft: Number(item.crop_left) || 0,
        }),
        filters: [],
        settings,
      };
    });
    return {
      id: uid('scn'),
      name: String(scn.name || `Scene ${idx + 1}`),
      hotkey: idx < 9 ? String(idx + 1) : undefined,
      background: '#111622',
      sources,
    };
  });

  const activeByName = scenes.find((s) => s.name === raw.current_program_scene || s.name === raw.current_scene) ?? scenes[0];
  const now = Date.now();
  return {
    id: uid('col'),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Imported OBS Collection',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    activeSceneId: activeByName.id,
    previewSceneId: scenes[1]?.id ?? activeByName.id,
    transition: { type: 'fade', durationMs: Number(raw.transition_duration) || 300 },
    scenes,
  };
}

/** Export a Rubicon OBS Scene Collection into standard OBS Studio JSON format. */
export function exportObsStudioJson(col: ObsSceneCollection): Record<string, any> {
  const obsType = (t: ObsSourceType): string => {
    switch (t) {
      case 'screen': return 'display_capture';
      case 'camera': return 'video_capture_device';
      case 'audio_input': return 'audio_input_capture';
      case 'media': return 'ffmpeg_source';
      case 'image': return 'image_source';
      case 'slideshow': return 'slideshow';
      case 'text': return 'text_ft2_source_v2';
      case 'browser': return 'browser_source';
      case 'clock': return 'text_ft2_source_v2';
      case 'color': return 'color_source_v3';
    }
  };
  const sources: any[] = [];
  const added = new Set<string>();
  for (const scene of col.scenes) {
    const items: any[] = [];
    for (let i = 0; i < scene.sources.length; i++) {
      const s = scene.sources[i];
      const uniqueName = added.has(s.name) ? `${s.name} (${scene.name})` : s.name;
      added.add(uniqueName);
      sources.push({
        id: obsType(s.type),
        name: uniqueName,
        muted: s.muted,
        volume: s.volume,
        settings: s.type === 'text'
          ? { text: s.settings?.text ?? '', font: { face: s.settings?.fontFamily ?? 'Sans Serif', size: s.settings?.fontSize ?? 48 } }
          : s.type === 'browser'
            ? { url: s.settings?.url ?? '', width: s.transform.width, height: s.transform.height }
            : { ...s.settings },
      });
      items.push({
        name: uniqueName,
        id: i + 1,
        visible: s.visible,
        locked: s.locked,
        pos: { x: s.transform.x, y: s.transform.y },
        bounds: { x: s.transform.width, y: s.transform.height },
        bounds_type: 2,
        rot: s.transform.rotation,
        crop_top: s.transform.cropTop,
        crop_right: s.transform.cropRight,
        crop_bottom: s.transform.cropBottom,
        crop_left: s.transform.cropLeft,
      });
    }
    sources.push({
      id: 'scene',
      name: scene.name,
      settings: { id_counter: items.length, items },
    });
  }
  const active = col.scenes.find((s) => s.id === col.activeSceneId) ?? col.scenes[0];
  return {
    name: col.name,
    current_scene: active?.name ?? '',
    current_program_scene: active?.name ?? '',
    transition_duration: col.transition.durationMs,
    scene_order: col.scenes.map((s) => ({ name: s.name })),
    sources,
  };
}

function ffmpegPathExists(configured: string): boolean {
  const bin = resolveBinary(configured, 'ffmpeg');
  if (path.isAbsolute(bin)) return fs.existsSync(bin);
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  return dirs.some((dir) => dir && exts.some((ext) => fs.existsSync(path.join(dir, bin + ext))));
}

function parseFfmpegStatsLine(line: string, session: ActiveBroadcastSession) {
  const fps = /\bfps=\s*([\d.]+)/.exec(line);
  if (fps) session.fps = Number(fps[1]);
  const br = /\bbitrate=\s*([\d.]+)kbits\/s/.exec(line);
  if (br) session.bitrateKbps = Math.round(Number(br[1]));
  const spd = /\bspeed=\s*([^\s]+)/.exec(line);
  if (spd) session.speed = spd[1];
  const drop = /\bdrop=\s*(\d+)/.exec(line);
  if (drop) session.droppedFrames = Number(drop[1]);
}

export class ObsStudioStore {
  readonly rootDir: string;
  readonly collectionsDir: string;
  readonly profilesDir: string;
  readonly recordingsDir: string;
  readonly assetsDir: string;
  readonly liveDir: string;

  private getConfig: () => Config;
  private ff?: FFmpeg;
  private listeners = new Set<(ev: ObsStudioEvent) => void>();
  private undoStacks = new Map<string, ObsSceneCollection[]>();
  private redoStacks = new Map<string, ObsSceneCollection[]>();
  private activeBroadcast: ActiveBroadcastSession | null = null;
  private exitHooked = false;

  constructor(dataDir: string, getConfig: () => Config, ff?: FFmpeg) {
    this.rootDir = path.join(dataDir, 'studio-obs');
    this.collectionsDir = path.join(this.rootDir, 'collections');
    this.profilesDir = path.join(this.rootDir, 'profiles');
    this.recordingsDir = path.join(this.rootDir, 'recordings');
    this.assetsDir = path.join(this.rootDir, 'assets');
    this.liveDir = path.join(this.rootDir, 'live');
    this.getConfig = getConfig;
    this.ff = ff;
    this.ensureInitialized();
  }

  private ensureInitialized() {
    for (const dir of [this.rootDir, this.collectionsDir, this.profilesDir, this.recordingsDir, this.assetsDir, this.liveDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const existingProfiles = this.listProfileFiles();
    if (!existingProfiles.length) {
      for (const p of defaultProfiles()) this.writeProfile(p);
    }
    const existingCollections = this.listCollectionFiles();
    let defaultColId = existingCollections[0] ? path.basename(existingCollections[0], '.json') : '';
    if (!existingCollections.length) {
      const col = createStarterCollection('Broadcast Suite', 'default');
      this.writeCollection(col);
      defaultColId = col.id;
    }
    const stateFile = path.join(this.rootDir, 'state.json');
    if (!fs.existsSync(stateFile)) {
      const state: ObsWorkspaceState = {
        activeCollectionId: defaultColId,
        activeProfileId: 'prof_1080p60',
        studioMode: false,
        safeZones: false,
        snapGuides: true,
        lowerThirds: defaultLowerThirds(),
        activeLowerThirdId: null,
        soundboard: defaultSoundboard(),
      };
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    }
  }

  subscribe(fn: (ev: ObsStudioEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  emit(type: ObsStudioEvent['type'], payload: Record<string, any>) {
    const ev: ObsStudioEvent = { type, at: Date.now(), payload };
    for (const fn of this.listeners) {
      try { fn(ev); } catch {}
    }
  }

  // ---------- Status & State ----------

  status(local: boolean) {
    const state = this.getState();
    const broadcast = this.broadcastStats();
    return {
      available: true,
      ffmpegAvailable: ffmpegPathExists(this.getConfig().ffmpegPath),
      local,
      activeCollectionId: state.activeCollectionId,
      activeProfileId: state.activeProfileId,
      studioMode: state.studioMode,
      transitions: [...OBS_TRANSITIONS],
      sourceTypes: [...OBS_SOURCE_TYPES],
      filterTypes: [...OBS_FILTER_TYPES],
      recordFormats: [...OBS_RECORD_FORMATS],
      collectionCount: this.listCollectionFiles().length,
      profileCount: this.listProfileFiles().length,
      recordingCount: this.listRecordings().length,
      broadcast,
      state,
    };
  }

  getState(): ObsWorkspaceState {
    const file = path.join(this.rootDir, 'state.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ObsWorkspaceState>;
      const cols = this.listCollections();
      const profs = this.listProfilesRaw();
      const activeCollectionId = cols.some((c) => c.id === parsed.activeCollectionId)
        ? parsed.activeCollectionId!
        : (cols[0]?.id ?? '');
      const activeProfileId = profs.some((p) => p.id === parsed.activeProfileId)
        ? parsed.activeProfileId!
        : (profs[0]?.id ?? 'prof_1080p60');
      return {
        activeCollectionId,
        activeProfileId,
        studioMode: Boolean(parsed.studioMode),
        safeZones: Boolean(parsed.safeZones),
        snapGuides: parsed.snapGuides !== false,
        lowerThirds: Array.isArray(parsed.lowerThirds) && parsed.lowerThirds.length ? parsed.lowerThirds : defaultLowerThirds(),
        activeLowerThirdId: typeof parsed.activeLowerThirdId === 'string' ? parsed.activeLowerThirdId : null,
        soundboard: Array.isArray(parsed.soundboard) && parsed.soundboard.length ? parsed.soundboard : defaultSoundboard(),
      };
    } catch {
      this.ensureInitialized();
      return JSON.parse(fs.readFileSync(file, 'utf8')) as ObsWorkspaceState;
    }
  }

  updateState(patch: Partial<ObsWorkspaceState>): ObsWorkspaceState {
    const cur = this.getState();
    const next: ObsWorkspaceState = {
      ...cur,
      ...(typeof patch.activeCollectionId === 'string' && this.getCollection(patch.activeCollectionId)
        ? { activeCollectionId: patch.activeCollectionId } : {}),
      ...(typeof patch.activeProfileId === 'string' && this.getProfileRaw(patch.activeProfileId)
        ? { activeProfileId: patch.activeProfileId } : {}),
      ...(typeof patch.studioMode === 'boolean' ? { studioMode: patch.studioMode } : {}),
      ...(typeof patch.safeZones === 'boolean' ? { safeZones: patch.safeZones } : {}),
      ...(typeof patch.snapGuides === 'boolean' ? { snapGuides: patch.snapGuides } : {}),
      ...(Array.isArray(patch.lowerThirds) ? { lowerThirds: patch.lowerThirds.slice(0, 32) } : {}),
      ...(patch.activeLowerThirdId === null || typeof patch.activeLowerThirdId === 'string'
        ? { activeLowerThirdId: patch.activeLowerThirdId } : {}),
      ...(Array.isArray(patch.soundboard) ? { soundboard: patch.soundboard.slice(0, 32) } : {}),
    };
    fs.writeFileSync(path.join(this.rootDir, 'state.json'), JSON.stringify(next, null, 2));
    this.emit('state', { state: next });
    return next;
  }

  dispatchCommand(cmd: ObsCommand) {
    if (cmd.action === 'toggle_studio_mode') {
      const cur = this.getState();
      this.updateState({ studioMode: !cur.studioMode });
    } else if (cmd.action === 'trigger_lower_third' && cmd.lowerThirdId) {
      this.updateState({ activeLowerThirdId: cmd.lowerThirdId });
    } else if (cmd.action === 'clear_lower_third') {
      this.updateState({ activeLowerThirdId: null });
    }
    this.emit('command', { command: cmd });
    return { ok: true, command: cmd };
  }

  // ---------- Scene Collections ----------

  private collectionPath(id: string): string {
    if (!SAFE_ID_RE.test(id)) throw new Error('Invalid collection ID.');
    return path.join(this.collectionsDir, `${id}.json`);
  }

  private listCollectionFiles(): string[] {
    if (!fs.existsSync(this.collectionsDir)) return [];
    return fs.readdirSync(this.collectionsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(this.collectionsDir, f))
      .sort();
  }

  private writeCollection(col: ObsSceneCollection) {
    fs.writeFileSync(this.collectionPath(col.id), JSON.stringify(col, null, 2));
  }

  listCollections(): Array<{
    id: string;
    name: string;
    revision: number;
    sceneCount: number;
    updatedAt: number;
  }> {
    const out: Array<{ id: string; name: string; revision: number; sceneCount: number; updatedAt: number }> = [];
    for (const file of this.listCollectionFiles()) {
      try {
        const col = JSON.parse(fs.readFileSync(file, 'utf8')) as ObsSceneCollection;
        out.push({
          id: col.id,
          name: col.name,
          revision: col.revision ?? 1,
          sceneCount: Array.isArray(col.scenes) ? col.scenes.length : 0,
          updatedAt: col.updatedAt ?? 0,
        });
      } catch {}
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getCollection(id: string): ObsSceneCollection | null {
    if (!SAFE_ID_RE.test(id)) return null;
    const file = path.join(this.collectionsDir, `${id}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as ObsSceneCollection;
    } catch {
      return null;
    }
  }

  historyState(id: string) {
    return {
      canUndo: (this.undoStacks.get(id)?.length ?? 0) > 0,
      canRedo: (this.redoStacks.get(id)?.length ?? 0) > 0,
    };
  }

  createCollection(opts: { name?: string; template?: 'default' | 'minimal' | 'podcast' | 'gaming'; duplicateFromId?: string } = {}): ObsSceneCollection {
    const label = opts.name?.trim() || 'Untitled Collection';
    let col: ObsSceneCollection;
    if (opts.duplicateFromId) {
      const base = this.getCollection(opts.duplicateFromId);
      if (!base) throw new Error('Source collection not found.');
      const now = Date.now();
      col = {
        ...structuredClone(base),
        id: uid('col'),
        name: label,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
    } else {
      col = createStarterCollection(label, opts.template ?? 'default');
    }
    this.writeCollection(col);
    this.emit('collection', { action: 'created', id: col.id, collection: col });
    return col;
  }

  importCollectionFromObs(raw: any): ObsSceneCollection {
    const col = importObsStudioJson(raw);
    this.writeCollection(col);
    this.emit('collection', { action: 'imported', id: col.id, collection: col });
    return col;
  }

  updateCollection(id: string, nextData: Partial<ObsSceneCollection>): ObsSceneCollection {
    const prev = this.getCollection(id);
    if (!prev) throw new Error('Scene collection not found.');
    const stack = this.undoStacks.get(id) ?? [];
    stack.push(structuredClone(prev));
    if (stack.length > 40) stack.shift();
    this.undoStacks.set(id, stack);
    this.redoStacks.set(id, []);

    const scenes = Array.isArray(nextData.scenes) && nextData.scenes.length ? nextData.scenes : prev.scenes;
    const activeSceneId = scenes.some((s) => s.id === nextData.activeSceneId) ? nextData.activeSceneId! : scenes[0].id;
    const previewSceneId = scenes.some((s) => s.id === nextData.previewSceneId) ? nextData.previewSceneId! : scenes[0].id;
    const transitionType = nextData.transition?.type && (OBS_TRANSITIONS as readonly string[]).includes(nextData.transition.type)
      ? nextData.transition.type
      : prev.transition.type;
    const durationMs = clamp(Number(nextData.transition?.durationMs ?? prev.transition.durationMs), 50, 3000);

    const updated: ObsSceneCollection = {
      ...prev,
      name: typeof nextData.name === 'string' && nextData.name.trim() ? nextData.name.trim().slice(0, 120) : prev.name,
      revision: (prev.revision ?? 1) + 1,
      updatedAt: Date.now(),
      activeSceneId,
      previewSceneId,
      transition: { type: transitionType, durationMs },
      scenes,
    };
    this.writeCollection(updated);
    this.emit('collection', { action: 'updated', id: updated.id, revision: updated.revision, collection: updated });
    return updated;
  }

  undoCollection(id: string): ObsSceneCollection {
    const cur = this.getCollection(id);
    if (!cur) throw new Error('Scene collection not found.');
    const stack = this.undoStacks.get(id);
    if (!stack || !stack.length) return cur;
    const prev = stack.pop()!;
    const redo = this.redoStacks.get(id) ?? [];
    redo.push(structuredClone(cur));
    this.redoStacks.set(id, redo);
    prev.revision = (cur.revision ?? 1) + 1;
    prev.updatedAt = Date.now();
    this.writeCollection(prev);
    this.emit('collection', { action: 'undo', id, revision: prev.revision, collection: prev });
    return prev;
  }

  redoCollection(id: string): ObsSceneCollection {
    const cur = this.getCollection(id);
    if (!cur) throw new Error('Scene collection not found.');
    const redo = this.redoStacks.get(id);
    if (!redo || !redo.length) return cur;
    const next = redo.pop()!;
    const stack = this.undoStacks.get(id) ?? [];
    stack.push(structuredClone(cur));
    this.undoStacks.set(id, stack);
    next.revision = (cur.revision ?? 1) + 1;
    next.updatedAt = Date.now();
    this.writeCollection(next);
    this.emit('collection', { action: 'redo', id, revision: next.revision, collection: next });
    return next;
  }

  deleteCollection(id: string): boolean {
    if (!SAFE_ID_RE.test(id)) return false;
    const files = this.listCollectionFiles();
    if (files.length <= 1) throw new Error('Cannot delete the last remaining scene collection.');
    const file = path.join(this.collectionsDir, `${id}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.undoStacks.delete(id);
    this.redoStacks.delete(id);
    const state = this.getState();
    if (state.activeCollectionId === id) {
      const remaining = this.listCollections();
      if (remaining[0]) this.updateState({ activeCollectionId: remaining[0].id });
    }
    this.emit('collection', { action: 'deleted', id });
    return true;
  }

  // ---------- Broadcast Profiles ----------

  private profilePath(id: string): string {
    if (!SAFE_ID_RE.test(id)) throw new Error('Invalid profile ID.');
    return path.join(this.profilesDir, `${id}.json`);
  }

  private listProfileFiles(): string[] {
    if (!fs.existsSync(this.profilesDir)) return [];
    return fs.readdirSync(this.profilesDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(this.profilesDir, f))
      .sort();
  }

  private writeProfile(profile: ObsProfile) {
    fs.writeFileSync(this.profilePath(profile.id), JSON.stringify(profile, null, 2), { mode: 0o600 });
  }

  listProfilesRaw(): ObsProfile[] {
    const out: ObsProfile[] = [];
    for (const file of this.listProfileFiles()) {
      try {
        out.push(JSON.parse(fs.readFileSync(file, 'utf8')) as ObsProfile);
      } catch {}
    }
    return out.sort((a, b) => Number(Boolean(b.builtIn)) - Number(Boolean(a.builtIn)) || a.name.localeCompare(b.name));
  }

  listProfilesPublic(): ObsProfilePublic[] {
    return this.listProfilesRaw().map(maskProfile);
  }

  getProfileRaw(id: string): ObsProfile | null {
    if (!SAFE_ID_RE.test(id)) return null;
    const file = path.join(this.profilesDir, `${id}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as ObsProfile;
    } catch {
      return null;
    }
  }

  createProfile(input: Partial<ObsProfile> & { name: string }): ObsProfilePublic {
    const base = defaultProfiles()[0];
    const name = input.name.trim().slice(0, 100);
    if (!name) throw new Error('Profile name is required.');
    const created: ObsProfile = {
      ...base,
      id: uid('prof'),
      name,
      builtIn: false,
      updatedAt: Date.now(),
      video: {
        baseWidth: clamp(Number(input.video?.baseWidth ?? base.video.baseWidth), 320, 7680),
        baseHeight: clamp(Number(input.video?.baseHeight ?? base.video.baseHeight), 240, 4320),
        outputWidth: clamp(Number(input.video?.outputWidth ?? input.video?.baseWidth ?? base.video.outputWidth), 320, 7680),
        outputHeight: clamp(Number(input.video?.outputHeight ?? input.video?.baseHeight ?? base.video.outputHeight), 240, 4320),
        fps: clamp(Number(input.video?.fps ?? base.video.fps), 15, 60),
      },
      output: {
        ...base.output,
        ...(input.output ?? {}),
        videoBitrateKbps: clamp(Number(input.output?.videoBitrateKbps ?? base.output.videoBitrateKbps), 500, 50000),
        crf: clamp(Number(input.output?.crf ?? base.output.crf), 12, 35),
        keyframeIntervalSec: clamp(Number(input.output?.keyframeIntervalSec ?? base.output.keyframeIntervalSec), 1, 10),
        replayBufferSec: clamp(Number(input.output?.replayBufferSec ?? base.output.replayBufferSec), 5, 300),
      },
      audio: {
        sampleRate: input.audio?.sampleRate === 44100 ? 44100 : 48000,
        channels: input.audio?.channels === 1 ? 1 : 2,
        bitrateKbps: clamp(Number(input.audio?.bitrateKbps ?? base.audio.bitrateKbps), 64, 320),
      },
      streamDestinations: [],
      hotkeys: { ...base.hotkeys, ...(input.hotkeys ?? {}) },
    };
    this.writeProfile(created);
    const pub = maskProfile(created);
    this.emit('profile', { action: 'created', profile: pub });
    return pub;
  }

  updateProfile(id: string, patch: Partial<ObsProfile>, allowDestinations: boolean): ObsProfilePublic {
    const prev = this.getProfileRaw(id);
    if (!prev) throw new Error('Broadcast profile not found.');

    let destinations = prev.streamDestinations;
    if (allowDestinations && Array.isArray(patch.streamDestinations)) {
      const prevById = new Map(prev.streamDestinations.map((d) => [d.id, d]));
      destinations = patch.streamDestinations.slice(0, 8).map((d: any) => {
        const destId = typeof d.id === 'string' && SAFE_ID_RE.test(d.id) ? d.id : uid('dst');
        const old = prevById.get(destId);
        const url = validateStreamUrl(String(d.url || ''));
        // Keep existing key if caller passed empty/omitted key and did not explicitly clear it.
        const key = typeof d.key === 'string'
          ? d.key.trim()
          : (d.clearKey ? '' : (old?.key ?? ''));
        const service = (['twitch', 'youtube', 'kick', 'custom_rtmp', 'srt'] as const).includes(d.service)
          ? d.service
          : 'custom_rtmp';
        return {
          id: destId,
          name: String(d.name || service).trim().slice(0, 80),
          service,
          url,
          key,
          enabled: d.enabled !== false,
        };
      });
    }

    const updated: ObsProfile = {
      ...prev,
      name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 100) : prev.name,
      updatedAt: Date.now(),
      video: {
        baseWidth: clamp(Number(patch.video?.baseWidth ?? prev.video.baseWidth), 320, 7680),
        baseHeight: clamp(Number(patch.video?.baseHeight ?? prev.video.baseHeight), 240, 4320),
        outputWidth: clamp(Number(patch.video?.outputWidth ?? prev.video.outputWidth), 320, 7680),
        outputHeight: clamp(Number(patch.video?.outputHeight ?? prev.video.outputHeight), 240, 4320),
        fps: clamp(Number(patch.video?.fps ?? prev.video.fps), 15, 60),
      },
      output: {
        ...prev.output,
        ...(patch.output ?? {}),
        videoBitrateKbps: clamp(Number(patch.output?.videoBitrateKbps ?? prev.output.videoBitrateKbps), 500, 50000),
        crf: clamp(Number(patch.output?.crf ?? prev.output.crf), 12, 35),
        keyframeIntervalSec: clamp(Number(patch.output?.keyframeIntervalSec ?? prev.output.keyframeIntervalSec), 1, 10),
        replayBufferSec: clamp(Number(patch.output?.replayBufferSec ?? prev.output.replayBufferSec), 5, 300),
      },
      audio: {
        sampleRate: patch.audio?.sampleRate === 44100 ? 44100 : (patch.audio?.sampleRate === 48000 ? 48000 : prev.audio.sampleRate),
        channels: patch.audio?.channels === 1 ? 1 : (patch.audio?.channels === 2 ? 2 : prev.audio.channels),
        bitrateKbps: clamp(Number(patch.audio?.bitrateKbps ?? prev.audio.bitrateKbps), 64, 320),
      },
      streamDestinations: destinations,
      hotkeys: patch.hotkeys && typeof patch.hotkeys === 'object' ? { ...prev.hotkeys, ...patch.hotkeys } : prev.hotkeys,
    };
    this.writeProfile(updated);
    const pub = maskProfile(updated);
    this.emit('profile', { action: 'updated', profile: pub });
    return pub;
  }

  deleteProfile(id: string): boolean {
    if (!SAFE_ID_RE.test(id)) return false;
    const files = this.listProfileFiles();
    if (files.length <= 1) throw new Error('Cannot delete the last remaining profile.');
    const file = path.join(this.profilesDir, `${id}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    const state = this.getState();
    if (state.activeProfileId === id) {
      const remaining = this.listProfilesRaw();
      if (remaining[0]) this.updateState({ activeProfileId: remaining[0].id });
    }
    this.emit('profile', { action: 'deleted', id });
    return true;
  }

  // ---------- Hardware Encoder Probe (On-Demand Only) ----------

  async probeEncoders(): Promise<{ available: HwAccel[]; recommended: HwAccel; ffmpegPath: string }> {
    const ffBin = resolveBinary(this.getConfig().ffmpegPath, 'ffmpeg');
    const available: HwAccel[] = ['none'];
    const order = encoderOrder(this.getConfig().hwAccel === 'none' ? 'nvenc' : this.getConfig().hwAccel);
    for (const id of order) {
      if (id === 'none') continue;
      if (this.ff) {
        const ok = await this.ff.chosenEncoderWorks(id);
        if (ok) available.push(id);
      }
    }
    const recommended = available.find((x) => x !== 'none') ?? 'none';
    return { available, recommended, ffmpegPath: ffBin };
  }

  // ---------- Live Broadcast & FFmpeg Ingest Pipeline ----------

  broadcastStats(): ObsBroadcastStats {
    const s = this.activeBroadcast;
    if (!s) {
      return {
        active: false,
        sessionId: null,
        mode: null,
        startedAt: null,
        uptimeSec: 0,
        encoder: null,
        targets: [],
        localHlsUrl: null,
        bytesIn: 0,
        chunksIn: 0,
        fps: null,
        bitrateKbps: null,
        speed: null,
        droppedFrames: 0,
        recordingFilename: null,
        error: null,
      };
    }
    return {
      active: s.child.exitCode === null && s.child.signalCode === null,
      sessionId: s.id,
      mode: s.mode,
      startedAt: s.startedAt,
      uptimeSec: Math.max(0, Math.floor((Date.now() - s.startedAt) / 1000)),
      encoder: s.encoder,
      targets: s.targets,
      localHlsUrl: s.localHls ? '/api/studio/obs/live/index.m3u8' : null,
      bytesIn: s.bytesIn,
      chunksIn: s.chunksIn,
      fps: s.fps,
      bitrateKbps: s.bitrateKbps,
      speed: s.speed,
      droppedFrames: s.droppedFrames,
      recordingFilename: s.recordingFilename,
      error: s.error,
    };
  }

  private async pickBroadcastEncoder(profile: ObsProfile): Promise<EncoderAdapter> {
    if (profile.output.encoder === 'none') return SOFTWARE;
    if (!this.ff) return SOFTWARE;
    const preferred = profile.output.encoder === 'auto'
      ? encoderOrder(this.getConfig().hwAccel === 'none' ? 'nvenc' : this.getConfig().hwAccel)
      : [profile.output.encoder, 'none' as HwAccel];
    return this.ff.pickEncoder(
      { codec: 'h264', width: profile.video.outputWidth, height: profile.video.outputHeight },
      preferred,
    );
  }

  async startBroadcast(opts: {
    mode: 'stream' | 'record' | 'both';
    profileId?: string;
    localHls?: boolean;
    inputFormat?: string;
  }): Promise<ObsBroadcastStats> {
    if (this.activeBroadcast && this.activeBroadcast.child.exitCode === null) {
      throw new Error('A broadcast or FFmpeg recording session is already active.');
    }
    const cfg = this.getConfig();
    const ffBin = resolveBinary(cfg.ffmpegPath, 'ffmpeg');
    if (!ffmpegPathExists(cfg.ffmpegPath)) {
      throw new Error('FFmpeg is not installed or not configured.');
    }

    const state = this.getState();
    const profile = this.getProfileRaw(opts.profileId || state.activeProfileId) ?? this.listProfilesRaw()[0];
    if (!profile) throw new Error('No broadcast profile found.');

    const wantStream = opts.mode === 'stream' || opts.mode === 'both';
    const wantRecord = opts.mode === 'record' || opts.mode === 'both';
    const enabledDests = wantStream ? profile.streamDestinations.filter((d) => d.enabled && d.url) : [];
    const localHls = wantStream && (opts.localHls ?? profile.output.localHlsEnabled);

    if (wantStream && !localHls && enabledDests.length === 0) {
      throw new Error('Enable Local Live HLS or add at least one enabled stream destination in Profile Settings.');
    }

    const adapter = await this.pickBroadcastEncoder(profile);
    const gop = Math.max(15, Math.round(profile.video.fps * profile.output.keyframeIntervalSec));
    const scaleFilter = `scale=${profile.video.outputWidth}:${profile.video.outputHeight}:force_original_aspect_ratio=decrease,pad=${profile.video.outputWidth}:${profile.video.outputHeight}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`;
    const vf = [...(adapter.uploadFilters.length ? [scaleFilter, ...adapter.uploadFilters] : [scaleFilter])].join(',');

    const args: string[] = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-stats',
      ...adapter.deviceArgs(cfg),
      '-fflags', '+genpts',
    ];
    if (opts.inputFormat && /^[a-z0-9_]+$/i.test(opts.inputFormat)) {
      args.push('-f', opts.inputFormat);
    }
    args.push('-i', 'pipe:0');

    // Video encode settings
    args.push(
      '-vf', vf,
      '-r', String(profile.video.fps),
      '-g', String(gop),
      '-keyint_min', String(gop),
      ...adapter.encodeArgs('h264', profile.output.videoBitrateKbps, profile.video.outputHeight),
    );
    if (adapter === SOFTWARE) {
      // Tune x264 for low-latency live streaming
      args.push('-tune', 'zerolatency');
    }
    // Audio encode settings
    args.push(
      '-c:a', 'aac',
      '-b:a', `${profile.audio.bitrateKbps}k`,
      '-ar', String(profile.audio.sampleRate),
      '-ac', String(profile.audio.channels),
    );

    const targets: string[] = [];
    let recordingPath: string | null = null;
    let recordingFilename: string | null = null;
    let recordingFormat: string | null = null;

    // Build FFmpeg outputs (supports multi-output simultaneously via separate output args!)
    const outputCount = (wantRecord ? 1 : 0) + (localHls ? 1 : 0) + enabledDests.length;
    const addOutputFlags = (index: number) => {
      if (index === 0) return;
      args.push(
        '-vf', vf,
        '-r', String(profile.video.fps),
        '-g', String(gop),
        '-keyint_min', String(gop),
        ...adapter.encodeArgs('h264', profile.output.videoBitrateKbps, profile.video.outputHeight),
        '-c:a', 'aac',
        '-b:a', `${profile.audio.bitrateKbps}k`,
        '-ar', String(profile.audio.sampleRate),
        '-ac', String(profile.audio.channels),
      );
    };

    let outIdx = 0;
    if (wantRecord) {
      addOutputFlags(outIdx++);
      const fmt = profile.output.recordFormat === 'mkv' ? 'mkv' : 'mp4';
      recordingFormat = fmt;
      recordingFilename = formatFilenamePattern(profile.output.filenamePattern, fmt);
      recordingPath = path.join(this.recordingsDir, recordingFilename);
      if (fmt === 'mp4') {
        args.push('-movflags', '+faststart', '-f', 'mp4', recordingPath);
      } else {
        args.push('-f', 'matroska', recordingPath);
      }
      targets.push(`Recording (${recordingFilename})`);
    }

    if (localHls) {
      // Clean old live segments before starting
      for (const f of fs.readdirSync(this.liveDir)) {
        try { fs.unlinkSync(path.join(this.liveDir, f)); } catch {}
      }
      addOutputFlags(outIdx++);
      const hlsPlaylist = path.join(this.liveDir, 'index.m3u8');
      const segPattern = path.join(this.liveDir, 'seg_%05d.ts');
      args.push(
        '-f', 'hls',
        '-hls_time', '2',
        '-hls_list_size', '6',
        '-hls_flags', 'delete_segments+append_list+independent_segments',
        '-hls_segment_filename', segPattern,
        hlsPlaylist,
      );
      targets.push('Rubicon Live HLS');
    }

    for (const dest of enabledDests) {
      addOutputFlags(outIdx++);
      const fullUrl = dest.service === 'srt'
        ? dest.url
        : dest.key
          ? `${dest.url.replace(/\/+$/, '')}/${dest.key}`
          : dest.url;
      if (dest.service === 'srt') {
        args.push('-f', 'mpegts', fullUrl);
      } else {
        args.push('-f', 'flv', fullUrl);
      }
      targets.push(`${dest.name} (${dest.service.toUpperCase()})`);
    }

    if (outputCount === 0) {
      throw new Error('No outputs configured.');
    }

    const child = spawn(ffBin, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    const sessionId = uid('live');
    let resolveExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => { resolveExit = r; });

    const session: ActiveBroadcastSession = {
      id: sessionId,
      mode: opts.mode,
      startedAt: Date.now(),
      encoder: adapter.id === 'none' ? 'libx264' : adapter.id,
      targets,
      localHls,
      recordingPath,
      recordingFilename,
      recordingFormat,
      child,
      bytesIn: 0,
      chunksIn: 0,
      fps: null,
      bitrateKbps: null,
      speed: null,
      droppedFrames: 0,
      error: null,
      stderrTail: '',
      exited,
    };

    child.stdin?.on('error', () => {});
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      session.stderrTail = (session.stderrTail + chunk).slice(-4000);
      for (const line of chunk.split(/[\r\n]+/)) {
        if (line.includes('frame=') || line.includes('bitrate=')) {
          parseFfmpegStatsLine(line, session);
        }
      }
    });
    child.on('error', (err) => {
      session.error = err.message;
      resolveExit(1);
    });
    child.on('exit', (code) => {
      if (code && code !== 0 && !session.error) {
        session.error = session.stderrTail.trim().split('\n').slice(-2).join(' ') || `FFmpeg exited with code ${code}`;
      }
      if (this.activeBroadcast === session) {
        this.emit('broadcast', { action: 'ended', stats: this.broadcastStats() });
      }
      resolveExit(code);
    });

    this.activeBroadcast = session;
    if (!this.exitHooked) {
      this.exitHooked = true;
      const clean = () => {
        if (this.activeBroadcast?.child && this.activeBroadcast.child.exitCode === null) {
          try { this.activeBroadcast.child.kill('SIGTERM'); } catch {}
        }
      };
      process.once('exit', clean);
      process.once('SIGINT', clean);
      process.once('SIGTERM', clean);
    }

    const stats = this.broadcastStats();
    this.emit('broadcast', { action: 'started', stats });
    return stats;
  }

  pushBroadcastChunk(sessionId: string, chunk: Buffer): { ok: boolean; bytesIn: number; chunksIn: number } {
    const s = this.activeBroadcast;
    if (!s || s.id !== sessionId) throw new Error('Broadcast session not found.');
    if (s.child.exitCode !== null || !s.child.stdin || s.child.stdin.destroyed) {
      throw new Error(s.error || 'Broadcast encoder is no longer running.');
    }
    if (chunk.length > 0) {
      s.child.stdin.write(chunk);
      s.bytesIn += chunk.length;
      s.chunksIn += 1;
    }
    return { ok: true, bytesIn: s.bytesIn, chunksIn: s.chunksIn };
  }

  async stopBroadcast(sessionId?: string): Promise<{ stats: ObsBroadcastStats; recording: ObsRecording | null }> {
    const s = this.activeBroadcast;
    if (!s || (sessionId && s.id !== sessionId)) {
      return { stats: this.broadcastStats(), recording: null };
    }
    try {
      if (s.child.stdin && !s.child.stdin.destroyed) s.child.stdin.end();
    } catch {}

    const killTimer = setTimeout(() => {
      try {
        if (s.child.exitCode === null) s.child.kill('SIGTERM');
      } catch {}
    }, 6000);
    const hardKill = setTimeout(() => {
      try {
        if (s.child.exitCode === null) s.child.kill('SIGKILL');
      } catch {}
    }, 10000);

    await s.exited.finally(() => {
      clearTimeout(killTimer);
      clearTimeout(hardKill);
    });

    let recording: ObsRecording | null = null;
    if (s.recordingPath && s.recordingFilename && fs.existsSync(s.recordingPath)) {
      const stat = fs.statSync(s.recordingPath);
      if (stat.size > 0) {
        recording = await this.indexRecordingFile(s.recordingPath, s.recordingFilename, 'recording', s.recordingFormat || 'mp4');
      }
    }

    if (this.activeBroadcast === s) this.activeBroadcast = null;
    const stats = this.broadcastStats();
    this.emit('broadcast', { action: 'stopped', stats, recording });
    return { stats, recording };
  }

  liveFilePath(relName: string): string | null {
    if (!SAFE_FILE_RE.test(relName) || relName === '.' || relName === '..') return null;
    const full = path.join(this.liveDir, relName);
    return fs.existsSync(full) ? full : null;
  }

  // ---------- Recordings & Replay Vault ----------

  private recordingMetaPath(id: string): string {
    return path.join(this.recordingsDir, `${id}.meta.json`);
  }

  private recordingThumbPath(id: string): string {
    return path.join(this.recordingsDir, `${id}.thumb.jpg`);
  }

  private async indexRecordingFile(
    filePath: string,
    filename: string,
    kind: 'recording' | 'replay' | 'remux',
    format: string,
    displayName?: string,
  ): Promise<ObsRecording> {
    const id = uid('rec');
    const stat = fs.statSync(filePath);
    let durationSec: number | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let hasThumb = false;

    const cfg = this.getConfig();
    const fpBin = resolveBinary(cfg.ffprobePath, 'ffprobe');
    const ffBin = resolveBinary(cfg.ffmpegPath, 'ffmpeg');

    try {
      const probed = await run(fpBin, [
        '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath,
      ], { lowPriority: true, timeoutMs: 8000 });
      if (probed.code === 0) {
        const parsed = JSON.parse(probed.stdout.toString('utf8'));
        const dur = Number(parsed?.format?.duration);
        if (Number.isFinite(dur) && dur > 0) durationSec = Math.round(dur * 10) / 10;
        const vStream = Array.isArray(parsed?.streams) ? parsed.streams.find((st: any) => st.codec_type === 'video') : null;
        if (vStream?.width) width = Number(vStream.width);
        if (vStream?.height) height = Number(vStream.height);
      }
    } catch {}

    if (format !== 'gif') {
      try {
        const thumbOut = this.recordingThumbPath(id);
        const thumbRes = await run(ffBin, [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', filePath, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', thumbOut,
        ], { lowPriority: true, timeoutMs: 10000 });
        if (thumbRes.code === 0 && fs.existsSync(thumbOut) && fs.statSync(thumbOut).size > 0) {
          hasThumb = true;
        }
      } catch {}
    }

    const rec: ObsRecording = {
      id,
      name: displayName || filename,
      filename,
      kind,
      format,
      bytes: stat.size,
      durationSec,
      width,
      height,
      createdAt: Date.now(),
      hasThumb,
      url: `/api/studio/obs/recordings/${encodeURIComponent(id)}/file`,
      thumbUrl: hasThumb ? `/api/studio/obs/recordings/${encodeURIComponent(id)}/thumb` : null,
    };
    fs.writeFileSync(this.recordingMetaPath(id), JSON.stringify(rec, null, 2));
    this.emit('recording', { action: 'added', recording: rec });
    return rec;
  }

  async saveRecordingBuffer(
    buf: Buffer,
    opts: { name?: string; ext?: string; kind?: 'recording' | 'replay'; autoRemux?: boolean } = {},
  ): Promise<ObsRecording> {
    if (!buf.length) throw new Error('Empty recording data.');
    const rawExt = (opts.ext || 'webm').replace(/^\./, '').toLowerCase();
    const ext = /^(webm|mp4|mkv|mov)$/.test(rawExt) ? rawExt : 'webm';
    const prefix = opts.kind === 'replay' ? 'Replay_%Y-%m-%d_%H-%M-%S' : 'Recording_%Y-%m-%d_%H-%M-%S';
    const filename = formatFilenamePattern(opts.name ? opts.name.replace(/\.[^.]+$/, '') : prefix, ext);
    const full = path.join(this.recordingsDir, filename);
    fs.writeFileSync(full, buf);

    const saved = await this.indexRecordingFile(full, filename, opts.kind ?? 'recording', ext, opts.name || filename);

    if (opts.autoRemux && ext === 'webm' && ffmpegPathExists(this.getConfig().ffmpegPath)) {
      try {
        return await this.remuxRecording(saved.id, 'mp4');
      } catch {
        // Keep original WebM recording if remux fails
      }
    }
    return saved;
  }

  listRecordings(): ObsRecording[] {
    if (!fs.existsSync(this.recordingsDir)) return [];
    const out: ObsRecording[] = [];
    for (const f of fs.readdirSync(this.recordingsDir)) {
      if (!f.endsWith('.meta.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.recordingsDir, f), 'utf8')) as ObsRecording;
        if (fs.existsSync(path.join(this.recordingsDir, rec.filename))) {
          out.push(rec);
        }
      } catch {}
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  getRecording(id: string): { meta: ObsRecording; filePath: string; thumbPath: string | null } | null {
    if (!SAFE_ID_RE.test(id)) return null;
    const metaFile = this.recordingMetaPath(id);
    if (!fs.existsSync(metaFile)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as ObsRecording;
      if (!SAFE_FILE_RE.test(meta.filename)) return null;
      const filePath = path.join(this.recordingsDir, meta.filename);
      if (!fs.existsSync(filePath)) return null;
      const thumbPath = this.recordingThumbPath(id);
      return { meta, filePath, thumbPath: fs.existsSync(thumbPath) ? thumbPath : null };
    } catch {
      return null;
    }
  }

  async remuxRecording(id: string, targetFormat: ObsRecordFormat): Promise<ObsRecording> {
    const found = this.getRecording(id);
    if (!found) throw new Error('Recording not found.');
    const cfg = this.getConfig();
    const ffBin = resolveBinary(cfg.ffmpegPath, 'ffmpeg');
    if (!ffmpegPathExists(cfg.ffmpegPath)) throw new Error('FFmpeg is required to remux recordings.');

    const base = path.basename(found.meta.filename, path.extname(found.meta.filename));
    const outFilename = `${base}_${Date.now().toString(36)}.${targetFormat}`;
    const outPath = path.join(this.recordingsDir, outFilename);

    let args: string[];
    if (targetFormat === 'gif') {
      args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', found.filePath,
        '-vf', 'fps=15,scale=720:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
        '-loop', '0', outPath,
      ];
    } else if (targetFormat === 'webm') {
      args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', found.filePath,
        '-c:v', 'libvpx', '-b:v', '4000k', '-c:a', 'libopus', '-b:a', '160k', outPath,
      ];
    } else if (targetFormat === 'mkv') {
      args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', found.filePath,
        '-c', 'copy', outPath,
      ];
    } else {
      // MP4: transcode cleanly to universally playable H.264/AAC with faststart
      args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', found.filePath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outPath,
      ];
    }

    const res = await run(ffBin, args, { lowPriority: true, timeoutMs: 180_000 });
    if (res.code !== 0 || !fs.existsSync(outPath)) {
      throw new Error(`Remux to ${targetFormat.toUpperCase()} failed: ${res.stderr.trim().slice(-240) || 'ffmpeg error'}`);
    }
    return this.indexRecordingFile(outPath, outFilename, 'remux', targetFormat, `${base}.${targetFormat}`);
  }

  deleteRecording(id: string): boolean {
    const found = this.getRecording(id);
    if (!found) return false;
    for (const p of [found.filePath, this.recordingMetaPath(id), this.recordingThumbPath(id)]) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
    this.emit('recording', { action: 'deleted', id });
    return true;
  }

  // ---------- Studio Assets (Overlays, Images, Media Clips, SFX) ----------

  listAssets(): ObsAsset[] {
    if (!fs.existsSync(this.assetsDir)) return [];
    const out: ObsAsset[] = [];
    for (const f of fs.readdirSync(this.assetsDir)) {
      if (!SAFE_FILE_RE.test(f)) continue;
      const full = path.join(this.assetsDir, f);
      let stat: fs.Stats;
      try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile()) continue;
      const ext = path.extname(f).toLowerCase();
      const kind: ObsAsset['kind'] = /\.(mp4|webm|mov|mkv)$/.test(ext) ? 'video'
        : /\.(mp3|wav|ogg|m4a|flac|aac)$/.test(ext) ? 'audio'
        : 'image';
      out.push({
        name: f,
        originalName: f,
        kind,
        bytes: stat.size,
        createdAt: Math.round(stat.mtimeMs),
        url: `/api/studio/obs/assets/${encodeURIComponent(f)}`,
      });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  saveAsset(originalName: string, buf: Buffer): ObsAsset {
    if (!buf.length) throw new Error('Empty asset upload.');
    const safeOrig = originalName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
    const ext = path.extname(safeOrig).toLowerCase();
    if (!/^\.(png|jpg|jpeg|webp|gif|svg|mp4|webm|mov|mp3|wav|ogg|m4a)$/.test(ext)) {
      throw new Error('Unsupported asset format. Allowed: images (png/jpg/webp/gif/svg), video (mp4/webm/mov), audio (mp3/wav/ogg/m4a).');
    }
    const base = path.basename(safeOrig, ext).slice(0, 48) || 'asset';
    const filename = `ast_${Date.now().toString(36)}_${base}${ext}`;
    const full = path.join(this.assetsDir, filename);
    fs.writeFileSync(full, buf);
    const kind: ObsAsset['kind'] = /\.(mp4|webm|mov)$/.test(ext) ? 'video'
      : /\.(mp3|wav|ogg|m4a)$/.test(ext) ? 'audio'
      : 'image';
    const asset: ObsAsset = {
      name: filename,
      originalName: safeOrig,
      kind,
      bytes: buf.length,
      createdAt: Date.now(),
      url: `/api/studio/obs/assets/${encodeURIComponent(filename)}`,
    };
    this.emit('asset', { action: 'added', asset });
    return asset;
  }

  assetPath(name: string): string | null {
    if (!SAFE_FILE_RE.test(name) || name === '.' || name === '..') return null;
    const full = path.join(this.assetsDir, name);
    return fs.existsSync(full) ? full : null;
  }

  deleteAsset(name: string): boolean {
    const full = this.assetPath(name);
    if (!full) return false;
    fs.unlinkSync(full);
    this.emit('asset', { action: 'deleted', name });
    return true;
  }
}
