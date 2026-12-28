// Native Rubicon Video Studio (OpenCutStudio rebuilt natively in Node 24 TypeScript — zero dependencies).
// Defines the complete NLE project model, aspect ratios, 33 transitions, export presets, and immutable edit operations.

export const FPS = 30;

export const ASPECT_RATIOS = [
  { key: '16:9', label: 'Widescreen (16:9)', width: 16, height: 9 },
  { key: '9:16', label: 'Portrait (9:16)', width: 9, height: 16 },
  { key: '1:1', label: 'Square (1:1)', width: 1, height: 1 },
  { key: '21:9', label: 'Cinematic (21:9)', width: 21, height: 9 },
  { key: '4:5', label: 'Social (4:5)', width: 4, height: 5 },
  { key: '2:3', label: 'Vertical (2:3)', width: 2, height: 3 },
  { key: '4:3', label: 'Classic (4:3)', width: 4, height: 3 },
] as const;

export type AspectRatio = (typeof ASPECT_RATIOS)[number]['key'];

export const TRANSITION_CATALOG = [
  ['crossfade', 'Crossfade'],
  ['cross-blur', 'Cross blur'],
  ['fade-black', 'Fade through black'],
  ['fade-white', 'Fade through white'],
  ['push-up', 'Push up'],
  ['push-down', 'Push down'],
  ['push-left', 'Push left'],
  ['push-right', 'Push right'],
  ['zoom-in', 'Zoom in'],
  ['zoom-out', 'Zoom out'],
  ['glitch', 'Glitch'],
  ['spin', 'Spin'],
  ['blinds', 'Blinds'],
  ['page-turn', 'Page turn'],
  ['collage', 'Collage'],
  ['burn', 'Burn'],
  ['pixelate', 'Pixelate'],
  ['bloom', 'Bloom'],
  ['horizontal-banding', 'Horizontal banding'],
  ['diamond-vertical', 'Vertical diamond'],
  ['diamond-horizontal', 'Horizontal diamond'],
  ['diagonal-wipe', 'Diagonal soft wipe'],
  ['cube', 'Cube'],
  ['reveal', 'Reveal'],
  ['wipe-up', 'Wipe up'],
  ['wipe-down', 'Wipe down'],
  ['wipe-left', 'Wipe left'],
  ['wipe-right', 'Wipe right'],
  ['exchange', 'Exchange'],
  ['flicker', 'Flicker'],
  ['tile', 'Tile'],
  ['wipe', 'Soft wipe'],
  ['mask', 'Video mask'],
] as const;

export type TransitionEffect = (typeof TRANSITION_CATALOG)[number][0];

export const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten'] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

export const EXPORT_PRESETS = {
  mp4: { label: 'MP4 Compatibility (H.264/AAC)', extension: 'mp4', video: 'libx264', gpu: 'h264_nvenc', audio: 'aac', pixelFormat: 'yuv420p' },
  hevc: { label: 'MP4 Smaller Files (HEVC/AAC)', extension: 'mp4', video: 'libx265', gpu: 'hevc_nvenc', audio: 'aac', pixelFormat: 'yuv420p' },
  webm: { label: 'WebM (VP9/Opus)', extension: 'webm', video: 'libvpx-vp9', gpu: '', audio: 'libopus', pixelFormat: 'yuv420p' },
  mov: { label: 'MOV Editing Master (ProRes 422/PCM)', extension: 'mov', video: 'prores_ks', gpu: '', audio: 'pcm_s16le', pixelFormat: 'yuv422p10le' },
  wav: { label: 'WAV Audio Only (PCM)', extension: 'wav', video: '', gpu: '', audio: 'pcm_s16le', pixelFormat: '' },
} as const;

export type ExportPreset = keyof typeof EXPORT_PRESETS;

export interface VideoMedia {
  id: string;
  name: string;
  kind: 'video' | 'audio' | 'image';
  file: string;
  thumbnail?: string;
  codec?: string;
  duration: number;
  width: number;
  height: number;
  size: number;
  hasAudio: boolean;
  waveform?: number[];
}

export interface VideoTrack {
  id: string;
  name: string;
  kind: 'video' | 'audio' | 'title';
  muted: boolean;
  locked: boolean;
  solo?: boolean;
}

export interface VideoMarker {
  id: string;
  time: number;
  label: string;
  color: string;
}

export interface ChromaKeyConfig {
  enabled: boolean;
  color: string;
  similarity: number;
  blend: number;
}

export interface TextStyleConfig {
  weight: number;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  outline: number;
  outlineColor: string;
  shadow: boolean;
  background: string | null;
}

export interface TextAnimationConfig {
  entrance: 'none' | 'fade' | 'slide-up' | 'slide-left' | 'zoom' | 'typewriter';
  exit: 'none' | 'fade' | 'slide-up' | 'slide-left' | 'zoom';
  continuous: 'none' | 'pulse' | 'float' | 'spin';
  duration: number;
}

export interface VideoClip {
  id: string;
  trackId: string;
  mediaId?: string;
  kind: 'video' | 'audio' | 'image' | 'text';
  name: string;
  start: number;
  duration: number;
  in: number;
  speed: number;
  volume: number;
  muted: boolean;
  fadeIn: number;
  fadeOut: number;
  pan: number;
  noiseReduction: boolean;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  blendMode: BlendMode;
  brightness: number;
  contrast: number;
  saturation: number;
  exposure: number;
  temperature: number;
  vignette: number;
  blur: number;
  cropLeft: number;
  cropRight: number;
  cropTop: number;
  cropBottom: number;
  chromaKey?: ChromaKeyConfig;
  reversed?: boolean;
  freezeFrame?: boolean;
  text: string;
  font: string;
  fontSize: number;
  color: string;
  textStyle?: TextStyleConfig;
  textAnimation?: TextAnimationConfig;
  transition: 'cut' | 'fade' | 'dissolve';
  transitionDuration: number;
  transitionEffect?: TransitionEffect;
  transitionOut: 'cut' | 'fade';
  transitionOutDuration: number;
}

export interface VideoProjectSettings {
  width: number;
  height: number;
  fps: '24' | '25' | '30' | '60';
  aspectRatio: AspectRatio;
  aspectRatioManuallyUpdated?: boolean;
}

export interface VideoProject {
  version: 1;
  id: string;
  name: string;
  media: VideoMedia[];
  tracks: VideoTrack[];
  clips: VideoClip[];
  markers: VideoMarker[];
  settings: VideoProjectSettings;
  selectedId: string | null;
  inPoint: number | null;
  outPoint: number | null;
  updatedAt: string;
  revision: number;
}

export interface VideoExportOptions {
  preset?: ExportPreset;
  resolution?: 'project' | '2160' | '1080' | '720' | '480';
  fps?: '24' | '25' | '30' | '60';
  quality?: 'high' | 'balanced' | 'small';
  name?: string;
  useGpu?: boolean;
  startTime?: number;
  endTime?: number;
}

export type VideoOperation =
  | { type: 'addClip'; mediaId: string; trackId?: string; start: number; duration?: number }
  | { type: 'addText'; trackId?: string; start: number; text: string; duration?: number }
  | { type: 'updateClip'; clipId: string; patch: Partial<Omit<VideoClip, 'id' | 'kind' | 'mediaId'>> }
  | { type: 'splitClip'; clipId: string; time: number }
  | { type: 'setClipSpeed'; clipId: string; speed: number }
  | { type: 'deleteClip'; clipId: string }
  | { type: 'rippleDelete'; clipId: string }
  | { type: 'duplicateClip'; clipId: string }
  | { type: 'detachAudio'; clipId: string }
  | { type: 'insertFreezeFrame'; clipId: string; time: number; duration?: number }
  | { type: 'deleteGap'; trackId: string; start: number; duration: number }
  | { type: 'addTrack'; kind: 'video' | 'audio' | 'title'; name?: string }
  | { type: 'updateTrack'; trackId: string; patch: Partial<Pick<VideoTrack, 'name' | 'muted' | 'locked' | 'solo'>> }
  | { type: 'deleteTrack'; trackId: string }
  | { type: 'removeMedia'; mediaId: string }
  | { type: 'addMarker'; time: number; label: string; color?: string }
  | { type: 'deleteMarker'; markerId: string }
  | { type: 'setRange'; inPoint?: number | null; outPoint?: number | null }
  | { type: 'importCaptions'; cues: { start: number; duration: number; text: string }[] }
  | { type: 'rename'; name: string }
  | { type: 'setAspectRatio'; ratio: AspectRatio }
  | { type: 'settings'; settings: Partial<VideoProjectSettings> }
  | { type: 'select'; clipId: string | null }
  | { type: 'batch'; operations: VideoOperation[] };

export function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function clamp(n: number, lo: number, hi: number): number {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

export function roundTime(t: number): number {
  return Math.max(0, Math.round(t * 1000) / 1000);
}

export function ratioResolution(ratio: AspectRatio, standard = 1080): { width: number; height: number } {
  const r = ASPECT_RATIOS.find((a) => a.key === ratio) ?? ASPECT_RATIOS[0];
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  if (r.width >= r.height) {
    return { width: even((r.width * standard) / r.height), height: even(standard) };
  }
  return { width: even(standard), height: even((r.height * standard) / r.width) };
}

export function exportDimensions(
  settings: { width: number; height: number },
  options: VideoExportOptions,
): { width: number; height: number } {
  const res = options.resolution ?? 'project';
  if (res === 'project') {
    return {
      width: Math.max(2, Math.round(settings.width / 2) * 2),
      height: Math.max(2, Math.round(settings.height / 2) * 2),
    };
  }
  const short = Number(res) || 1080;
  const long = (short * 16) / 9;
  const boundW = settings.width === settings.height ? short : settings.width > settings.height ? long : short;
  const boundH = settings.width === settings.height ? short : settings.width > settings.height ? short : long;
  const scale = Math.min(boundW / settings.width, boundH / settings.height);
  return {
    width: Math.max(2, Math.round((settings.width * scale) / 2) * 2),
    height: Math.max(2, Math.round((settings.height * scale) / 2) * 2),
  };
}

export function createEmptyProject(name = 'Untitled Project', id = uid('vproj')): VideoProject {
  return {
    version: 1,
    id,
    name: name.trim() || 'Untitled Project',
    media: [],
    tracks: [
      { id: 't_title_1', name: 'Titles 1', kind: 'title', muted: false, locked: false },
      { id: 't_video_1', name: 'Video 1', kind: 'video', muted: false, locked: false },
      { id: 't_audio_1', name: 'Audio 1', kind: 'audio', muted: false, locked: false },
    ],
    clips: [],
    markers: [],
    settings: { width: 1920, height: 1080, fps: '60', aspectRatio: '16:9', aspectRatioManuallyUpdated: false },
    selectedId: null,
    inPoint: null,
    outPoint: null,
    updatedAt: new Date().toISOString(),
    revision: 0,
  };
}

export function projectDuration(project: VideoProject): number {
  let end = 0;
  for (const c of project.clips) {
    end = Math.max(end, c.start + c.duration);
  }
  return roundTime(end);
}

function makeDefaultClip(base: {
  trackId: string;
  kind: VideoClip['kind'];
  name: string;
  start: number;
  duration: number;
  mediaId?: string;
  text?: string;
}): VideoClip {
  return {
    id: uid('clip'),
    trackId: base.trackId,
    ...(base.mediaId ? { mediaId: base.mediaId } : {}),
    kind: base.kind,
    name: base.name,
    start: roundTime(base.start),
    duration: Math.max(1 / 60, roundTime(base.duration)),
    in: 0,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    pan: 0,
    noiseReduction: false,
    x: 50,
    y: 50,
    scale: 100,
    rotation: 0,
    opacity: 1,
    blendMode: 'normal',
    brightness: 0,
    contrast: 1,
    saturation: 1,
    exposure: 0,
    temperature: 0,
    vignette: 0,
    blur: 0,
    cropLeft: 0,
    cropRight: 0,
    cropTop: 0,
    cropBottom: 0,
    text: base.text ?? '',
    font: 'system-ui',
    fontSize: 64,
    color: '#ffffff',
    textStyle: {
      weight: 700,
      italic: false,
      align: 'center',
      outline: 2,
      outlineColor: '#000000',
      shadow: true,
      background: null,
    },
    textAnimation: { entrance: 'fade', exit: 'fade', continuous: 'none', duration: 0.4 },
    transition: 'cut',
    transitionDuration: 0.5,
    transitionEffect: 'crossfade',
    transitionOut: 'cut',
    transitionOutDuration: 0.5,
  };
}

function ensureTrackUnlocked(project: VideoProject, trackId: string) {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) throw new Error('Track not found.');
  if (track.locked) throw new Error(`Track "${track.name}" is locked.`);
  return track;
}

function trackCompatible(trackKind: VideoTrack['kind'], clipKind: VideoClip['kind']): boolean {
  if (clipKind === 'text') return trackKind === 'title' || trackKind === 'video';
  if (clipKind === 'audio') return trackKind === 'audio';
  return trackKind === 'video';
}

export function applyVideoOperation(project: VideoProject, op: VideoOperation): VideoProject {
  const next = structuredClone(project);
  applyMutable(next, op);
  next.revision = (project.revision ?? 0) + 1;
  next.updatedAt = new Date().toISOString();
  return next;
}

function applyMutable(p: VideoProject, op: VideoOperation): void {
  if (op.type === 'batch') {
    for (const sub of op.operations) applyMutable(p, sub);
    return;
  }

  switch (op.type) {
    case 'rename': {
      const name = op.name.trim();
      if (!name) throw new Error('Project name cannot be empty.');
      p.name = name.slice(0, 100);
      return;
    }
    case 'select': {
      p.selectedId = op.clipId && p.clips.some((c) => c.id === op.clipId) ? op.clipId : null;
      return;
    }
    case 'setRange': {
      if (op.inPoint !== undefined) p.inPoint = op.inPoint === null ? null : roundTime(op.inPoint);
      if (op.outPoint !== undefined) p.outPoint = op.outPoint === null ? null : roundTime(op.outPoint);
      if (p.inPoint !== null && p.outPoint !== null && p.outPoint < p.inPoint) {
        const tmp = p.inPoint;
        p.inPoint = p.outPoint;
        p.outPoint = tmp;
      }
      return;
    }
    case 'setAspectRatio': {
      const res = ratioResolution(op.ratio, 1080);
      p.settings = {
        ...p.settings,
        width: res.width,
        height: res.height,
        aspectRatio: op.ratio,
        aspectRatioManuallyUpdated: true,
      };
      return;
    }
    case 'settings': {
      p.settings = { ...p.settings, ...op.settings };
      return;
    }
    case 'addTrack': {
      const count = p.tracks.filter((t) => t.kind === op.kind).length + 1;
      const label = op.name?.trim() || `${op.kind[0].toUpperCase()}${op.kind.slice(1)} ${count}`;
      const track: VideoTrack = { id: uid(`t_${op.kind}`), name: label, kind: op.kind, muted: false, locked: false };
      if (op.kind === 'title') p.tracks.unshift(track);
      else if (op.kind === 'audio') p.tracks.push(track);
      else {
        const idx = p.tracks.findIndex((t) => t.kind === 'audio');
        if (idx >= 0) p.tracks.splice(idx, 0, track);
        else p.tracks.push(track);
      }
      return;
    }
    case 'updateTrack': {
      const t = p.tracks.find((x) => x.id === op.trackId);
      if (!t) throw new Error('Track not found.');
      if (typeof op.patch.name === 'string' && op.patch.name.trim()) t.name = op.patch.name.trim().slice(0, 80);
      if (typeof op.patch.muted === 'boolean') t.muted = op.patch.muted;
      if (typeof op.patch.locked === 'boolean') t.locked = op.patch.locked;
      if (typeof op.patch.solo === 'boolean') t.solo = op.patch.solo;
      return;
    }
    case 'deleteTrack': {
      if (p.tracks.length <= 1) throw new Error('Keep at least one track.');
      const t = ensureTrackUnlocked(p, op.trackId);
      p.tracks = p.tracks.filter((x) => x.id !== t.id);
      p.clips = p.clips.filter((c) => c.trackId !== t.id);
      if (p.selectedId && !p.clips.some((c) => c.id === p.selectedId)) p.selectedId = null;
      return;
    }
    case 'removeMedia': {
      p.media = p.media.filter((m) => m.id !== op.mediaId);
      p.clips = p.clips.filter((c) => c.mediaId !== op.mediaId);
      if (p.selectedId && !p.clips.some((c) => c.id === p.selectedId)) p.selectedId = null;
      return;
    }
    case 'addClip': {
      const media = p.media.find((m) => m.id === op.mediaId);
      if (!media) throw new Error('Media item not found.');
      let track = op.trackId ? p.tracks.find((t) => t.id === op.trackId) : undefined;
      if (!track || !trackCompatible(track.kind, media.kind)) {
        track = p.tracks.find((t) => trackCompatible(t.kind, media.kind) && !t.locked);
      }
      if (!track) {
        const k = media.kind === 'audio' ? 'audio' : 'video';
        track = { id: uid(`t_${k}`), name: `${k[0].toUpperCase()}${k.slice(1)} ${p.tracks.length + 1}`, kind: k, muted: false, locked: false };
        p.tracks.push(track);
      }
      if (track.locked) throw new Error(`Track "${track.name}" is locked.`);
      const dur = op.duration ? clamp(op.duration, 1 / 60, media.kind === 'image' ? 3600 : media.duration) : media.duration;
      const clip = makeDefaultClip({
        trackId: track.id,
        mediaId: media.id,
        kind: media.kind,
        name: media.name,
        start: op.start,
        duration: dur,
      });
      p.clips.push(clip);
      p.selectedId = clip.id;
      return;
    }
    case 'addText': {
      let track = op.trackId ? p.tracks.find((t) => t.id === op.trackId) : p.tracks.find((t) => t.kind === 'title' && !t.locked);
      if (!track) {
        track = { id: uid('t_title'), name: 'Titles', kind: 'title', muted: false, locked: false };
        p.tracks.unshift(track);
      }
      if (track.locked) throw new Error(`Track "${track.name}" is locked.`);
      const clip = makeDefaultClip({
        trackId: track.id,
        kind: 'text',
        name: op.text.trim().slice(0, 40) || 'Title',
        start: op.start,
        duration: op.duration ?? 4,
        text: op.text.trim(),
      });
      p.clips.push(clip);
      p.selectedId = clip.id;
      return;
    }
    case 'updateClip': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip) throw new Error('Clip not found.');
      ensureTrackUnlocked(p, clip.trackId);
      const patch = op.patch;
      if (patch.trackId && patch.trackId !== clip.trackId) {
        const dest = ensureTrackUnlocked(p, patch.trackId);
        if (!trackCompatible(dest.kind, clip.kind)) throw new Error('Cannot move clip to an incompatible track.');
        clip.trackId = dest.id;
      }
      const media = clip.mediaId ? p.media.find((m) => m.id === clip.mediaId) : null;
      if (patch.start !== undefined) clip.start = roundTime(Math.max(0, patch.start));
      if (patch.in !== undefined) clip.in = roundTime(Math.max(0, patch.in));
      if (patch.duration !== undefined) {
        const maxDur = media && clip.kind !== 'image' && !clip.freezeFrame
          ? Math.max(1 / 60, (media.duration - clip.in) / Math.max(0.25, clip.speed))
          : 86400;
        clip.duration = roundTime(clamp(patch.duration, 1 / 60, maxDur));
      }
      if (patch.speed !== undefined) {
        const nextSpeed = clamp(patch.speed, 0.25, 4);
        const sourceLen = clip.duration * clip.speed;
        clip.speed = nextSpeed;
        clip.duration = roundTime(Math.max(1 / 60, sourceLen / nextSpeed));
      }
      if (patch.name !== undefined) clip.name = String(patch.name).slice(0, 120);
      if (patch.volume !== undefined) clip.volume = clamp(patch.volume, 0, 2);
      if (patch.muted !== undefined) clip.muted = Boolean(patch.muted);
      if (patch.fadeIn !== undefined) clip.fadeIn = roundTime(clamp(patch.fadeIn, 0, clip.duration));
      if (patch.fadeOut !== undefined) clip.fadeOut = roundTime(clamp(patch.fadeOut, 0, clip.duration));
      if (patch.pan !== undefined) clip.pan = clamp(patch.pan, -1, 1);
      if (patch.noiseReduction !== undefined) clip.noiseReduction = Boolean(patch.noiseReduction);
      if (patch.x !== undefined) clip.x = clamp(patch.x, 0, 100);
      if (patch.y !== undefined) clip.y = clamp(patch.y, 0, 100);
      if (patch.scale !== undefined) clip.scale = clamp(patch.scale, 10, 300);
      if (patch.rotation !== undefined) clip.rotation = clamp(patch.rotation, -180, 180);
      if (patch.opacity !== undefined) clip.opacity = clamp(patch.opacity, 0, 1);
      if (patch.blendMode !== undefined) clip.blendMode = patch.blendMode;
      if (patch.brightness !== undefined) clip.brightness = clamp(patch.brightness, -1, 1);
      if (patch.contrast !== undefined) clip.contrast = clamp(patch.contrast, 0, 3);
      if (patch.saturation !== undefined) clip.saturation = clamp(patch.saturation, 0, 3);
      if (patch.exposure !== undefined) clip.exposure = clamp(patch.exposure, -1, 1);
      if (patch.temperature !== undefined) clip.temperature = clamp(patch.temperature, -1, 1);
      if (patch.vignette !== undefined) clip.vignette = clamp(patch.vignette, 0, 1);
      if (patch.blur !== undefined) clip.blur = clamp(patch.blur, 0, 20);
      if (patch.cropLeft !== undefined) clip.cropLeft = clamp(patch.cropLeft, 0, 45);
      if (patch.cropRight !== undefined) clip.cropRight = clamp(patch.cropRight, 0, 45);
      if (patch.cropTop !== undefined) clip.cropTop = clamp(patch.cropTop, 0, 45);
      if (patch.cropBottom !== undefined) clip.cropBottom = clamp(patch.cropBottom, 0, 45);
      if (patch.chromaKey !== undefined) clip.chromaKey = patch.chromaKey;
      if (patch.reversed !== undefined) clip.reversed = Boolean(patch.reversed);
      if (patch.freezeFrame !== undefined) clip.freezeFrame = Boolean(patch.freezeFrame);
      if (patch.text !== undefined) clip.text = String(patch.text).slice(0, 500);
      if (patch.font !== undefined) clip.font = String(patch.font).slice(0, 80);
      if (patch.fontSize !== undefined) clip.fontSize = clamp(patch.fontSize, 8, 240);
      if (patch.color !== undefined) clip.color = patch.color;
      if (patch.textStyle !== undefined) clip.textStyle = { ...(clip.textStyle ?? { weight: 700, italic: false, align: 'center', outline: 2, outlineColor: '#000000', shadow: true, background: null }), ...patch.textStyle };
      if (patch.textAnimation !== undefined) clip.textAnimation = { ...(clip.textAnimation ?? { entrance: 'fade', exit: 'fade', continuous: 'none', duration: 0.4 }), ...patch.textAnimation };
      if (patch.transition !== undefined) clip.transition = patch.transition;
      if (patch.transitionDuration !== undefined) clip.transitionDuration = clamp(patch.transitionDuration, 0, 5);
      if (patch.transitionEffect !== undefined) clip.transitionEffect = patch.transitionEffect;
      if (patch.transitionOut !== undefined) clip.transitionOut = patch.transitionOut;
      if (patch.transitionOutDuration !== undefined) clip.transitionOutDuration = clamp(patch.transitionOutDuration, 0, 5);
      return;
    }
    case 'setClipSpeed': {
      applyMutable(p, { type: 'updateClip', clipId: op.clipId, patch: { speed: op.speed } });
      return;
    }
    case 'splitClip': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip) throw new Error('Clip not found.');
      ensureTrackUnlocked(p, clip.trackId);
      const offset = roundTime(op.time - clip.start);
      if (offset <= 0.05 || offset >= clip.duration - 0.05) {
        throw new Error('Move the playhead inside the clip to split it.');
      }
      const right: VideoClip = {
        ...structuredClone(clip),
        id: uid('clip'),
        start: roundTime(clip.start + offset),
        duration: roundTime(clip.duration - offset),
        in: clip.kind === 'image' || clip.kind === 'text' ? clip.in : roundTime(clip.in + offset * clip.speed),
        fadeIn: 0,
      };
      clip.duration = offset;
      clip.fadeOut = 0;
      p.clips.push(right);
      p.selectedId = right.id;
      return;
    }
    case 'duplicateClip': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip) throw new Error('Clip not found.');
      ensureTrackUnlocked(p, clip.trackId);
      const copy: VideoClip = {
        ...structuredClone(clip),
        id: uid('clip'),
        start: roundTime(clip.start + clip.duration),
      };
      p.clips.push(copy);
      p.selectedId = copy.id;
      return;
    }
    case 'deleteClip': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip) throw new Error('Clip not found.');
      ensureTrackUnlocked(p, clip.trackId);
      p.clips = p.clips.filter((c) => c.id !== clip.id);
      if (p.selectedId === clip.id) p.selectedId = null;
      return;
    }
    case 'rippleDelete': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip) throw new Error('Clip not found.');
      ensureTrackUnlocked(p, clip.trackId);
      const shift = clip.duration;
      const trackId = clip.trackId;
      const end = clip.start + clip.duration;
      p.clips = p.clips.filter((c) => c.id !== clip.id);
      for (const c of p.clips) {
        if (c.trackId === trackId && c.start >= end - 0.001) {
          c.start = roundTime(Math.max(0, c.start - shift));
        }
      }
      if (p.selectedId === clip.id) p.selectedId = null;
      return;
    }
    case 'deleteGap': {
      ensureTrackUnlocked(p, op.trackId);
      const end = op.start + op.duration;
      for (const c of p.clips) {
        if (c.trackId === op.trackId && c.start >= end - 0.001) {
          c.start = roundTime(Math.max(0, c.start - op.duration));
        }
      }
      return;
    }
    case 'detachAudio': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip || clip.kind !== 'video') throw new Error('Select a video clip with audio to detach.');
      const media = p.media.find((m) => m.id === clip.mediaId);
      if (!media?.hasAudio) throw new Error('This video clip has no audio track.');
      ensureTrackUnlocked(p, clip.trackId);
      let audioTrack = p.tracks.find((t) => t.kind === 'audio' && !t.locked);
      if (!audioTrack) {
        audioTrack = { id: uid('t_audio'), name: 'Audio 1', kind: 'audio', muted: false, locked: false };
        p.tracks.push(audioTrack);
      }
      const audioClip: VideoClip = {
        ...structuredClone(clip),
        id: uid('clip'),
        trackId: audioTrack.id,
        kind: 'audio',
        name: `${clip.name} (Audio)`,
        muted: false,
      };
      clip.muted = true;
      p.clips.push(audioClip);
      p.selectedId = audioClip.id;
      return;
    }
    case 'insertFreezeFrame': {
      const clip = p.clips.find((c) => c.id === op.clipId);
      if (!clip || clip.kind !== 'video') throw new Error('Select a video clip for freeze frame.');
      ensureTrackUnlocked(p, clip.trackId);
      const hold = clamp(op.duration ?? 2, 0.2, 30);
      const localOffset = clamp(op.time - clip.start, 0, clip.duration);
      const freeze: VideoClip = {
        ...structuredClone(clip),
        id: uid('clip'),
        name: `${clip.name} (Freeze)`,
        start: roundTime(clip.start + localOffset),
        duration: hold,
        in: roundTime(clip.in + localOffset * clip.speed),
        muted: true,
        freezeFrame: true,
      };
      if (localOffset > 0.05 && localOffset < clip.duration - 0.05) {
        const tail: VideoClip = {
          ...structuredClone(clip),
          id: uid('clip'),
          start: roundTime(freeze.start + hold),
          duration: roundTime(clip.duration - localOffset),
          in: roundTime(clip.in + localOffset * clip.speed),
        };
        clip.duration = roundTime(localOffset);
        p.clips.push(freeze, tail);
      } else {
        freeze.start = roundTime(clip.start + clip.duration);
        p.clips.push(freeze);
      }
      p.selectedId = freeze.id;
      return;
    }
    case 'addMarker': {
      p.markers.push({
        id: uid('mrk'),
        time: roundTime(op.time),
        label: op.label.trim().slice(0, 120) || 'Marker',
        color: op.color || '#f2b544',
      });
      p.markers.sort((a, b) => a.time - b.time);
      return;
    }
    case 'deleteMarker': {
      p.markers = p.markers.filter((m) => m.id !== op.markerId);
      return;
    }
    case 'importCaptions': {
      let track = p.tracks.find((t) => t.kind === 'title' && !t.locked);
      if (!track) {
        track = { id: uid('t_title'), name: 'Captions', kind: 'title', muted: false, locked: false };
        p.tracks.unshift(track);
      }
      for (const cue of op.cues) {
        const clip = makeDefaultClip({
          trackId: track.id,
          kind: 'text',
          name: cue.text.slice(0, 32),
          start: cue.start,
          duration: Math.max(0.1, cue.duration),
          text: cue.text,
        });
        clip.y = 86;
        clip.fontSize = 44;
        clip.textStyle = {
          weight: 600,
          italic: false,
          align: 'center',
          outline: 2,
          outlineColor: '#000000',
          shadow: true,
          background: '#141823',
        };
        p.clips.push(clip);
      }
      return;
    }
  }
}
