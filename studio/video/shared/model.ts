import { z } from 'zod';
import { transitionEffects } from './transitions.js';
import { decodeFont } from './fonts.js';
import {
  aspectRatioSchema,
  matchMediaRatio,
  ratioForDimensions,
  ratioResolution,
} from './aspect-ratio.js';

export const FPS = 30;
const seconds = z.number().finite().min(0).max(86400);
const id = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
const filename = z
  .string()
  .max(200)
  .regex(/^[a-zA-Z0-9_.-]+$/);
export const importPlacementSchema = z.object({ trackId: id, start: seconds });
export type ImportPlacement = z.infer<typeof importPlacementSchema>;
export const mediaSchema = z.object({
  id,
  name: z.string().max(200),
  kind: z.enum(['video', 'audio', 'image']),
  file: filename,
  thumbnail: filename.optional(),
  proxy: filename.optional(),
  previewRequired: z.boolean().optional(),
  preparation: z.enum(['queued', 'running', 'ready', 'failed', 'cancelled']).optional(),
  preparationError: z.string().optional(),
  codec: z.string().optional(),
  pixelFormat: z.string().optional(),
  container: z.string().optional(),
  duration: z.number().finite().positive().max(86400),
  width: z.number().min(0),
  height: z.number().min(0),
  size: z.number().min(0),
  hasAudio: z.boolean(),
  waveform: z.array(z.number().min(0).max(1)).max(500).optional(),
  waveformDetail: z
    .object({
      file: filename,
      version: z.literal(1),
      samples: z.number().int().positive().max(8640000),
      samplesPerSecond: z.literal(100),
    })
    .optional(),
  waveformPreparation: z.enum(['queued', 'running', 'ready', 'failed', 'cancelled']).optional(),
});
export type Media = z.infer<typeof mediaSchema>;
export const trackSchema = z.object({
  id,
  name: z.string().min(1).max(80),
  kind: z.enum(['video', 'audio', 'title']),
  muted: z.boolean(),
  locked: z.boolean(),
  solo: z.boolean().optional(),
});
export type Track = z.infer<typeof trackSchema>;
export const markerSchema = z.object({
  id,
  time: seconds,
  label: z.string().min(1).max(120),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#3b82f6'),
});
export type Marker = z.infer<typeof markerSchema>;
export const blendModes = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten'] as const;
export type BlendMode = (typeof blendModes)[number];
export const chromaKeySchema = z.object({
  enabled: z.boolean(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#00b140'),
  similarity: z.number().finite().min(0.01).max(1).default(0.18),
  blend: z.number().finite().min(0).max(1).default(0.08),
});
export type ChromaKey = z.infer<typeof chromaKeySchema>;
export const textRunSchema = z.object({
  start: z.number().int().min(0).max(500), end: z.number().int().min(1).max(500),
  weight: z.number().int().min(100).max(900).optional(), italic: z.boolean().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
}).refine((s) => s.end > s.start, 'A text style range must have an end after its start.');
export const textStyleSchema = z.object({
  weight: z.number().int().min(100).max(900).default(600),
  italic: z.boolean().default(false),
  align: z.enum(['left', 'center', 'right']).default('center'),
  direction: z.enum(['auto', 'ltr', 'rtl']).default('auto'),
  width: z.number().min(10).max(100).default(90),
  lineHeight: z.number().min(.5).max(3).default(1.2),
  letterSpacing: z.number().min(-10).max(40).default(0),
  outline: z.number().min(0).max(20).default(0),
  outlineColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#000000'),
  shadow: z.boolean().default(true),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().default(null),
  gradient: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().default(null),
  highlight: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#ffe04b'),
  patternMediaId: id.nullable().default(null),
  maskMediaId: id.nullable().default(null),
});
export const textAnimationSchema = z.object({
  entrance: z.enum(['none', 'fade', 'slide-up', 'slide-left', 'zoom', 'typewriter']).default('none'),
  exit: z.enum(['none', 'fade', 'slide-up', 'slide-left', 'zoom']).default('none'),
  continuous: z.enum(['none', 'pulse', 'float', 'spin']).default('none'),
  duration: z.number().min(.05).max(5).default(.6),
  spread: z.enum(['all', 'line', 'word', 'grapheme']).default('all'),
  order: z.enum(['forward', 'reverse', 'random']).default('forward'),
  delay: z.number().min(0).max(1).default(.06),
});
export const keyframeSchema = z.object({
  time: seconds,
  property: z.enum(['x', 'y', 'scale', 'rotation', 'opacity', 'color']),
  value: z.union([z.number().finite().min(-10000).max(10000), z.string().regex(/^#[0-9a-fA-F]{6}$/)]),
  interpolation: z.enum(['linear', 'step', 'bezier']).default('linear'),
  easing: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).optional(),
  mode: z.enum(['replace', 'add', 'multiply']).default('replace'),
}).superRefine((key, ctx) => {
  if ((key.property === 'color') !== (typeof key.value === 'string'))
    ctx.addIssue({ code: 'custom', message: 'Color keys need a hex color; other keys need a number.' });
});
const wordTimingSchema = z.object({ text: z.string().min(1).max(500), start: seconds, end: seconds })
  .refine((w) => w.end > w.start, 'A word must end after it starts.');
export const transitionEdgeSchema = z.object({
  id, fromId: id, toId: id, effect: z.enum(transitionEffects),
  duration: z.number().finite().min(.25).max(5), maskMediaId: id.optional(),
  fromExtension: seconds, toExtension: seconds, shift: z.number().finite(),
});
export type TransitionEdge = z.infer<typeof transitionEdgeSchema>;
export const clipSchema = z.object({
  id,
  trackId: id,
  mediaId: id.optional(),
  kind: z.enum(['video', 'audio', 'image', 'text']),
  name: z.string().max(200),
  start: seconds,
  duration: z
    .number()
    .finite()
    .min(1 / 60)
    .max(86400),
  in: seconds,
  speed: z.number().finite().min(0.25).max(4).optional(),
  volume: z.number().finite().min(0).max(2),
  muted: z.boolean(),
  fadeIn: seconds,
  fadeOut: seconds,
  x: z.number().finite().min(0).max(100),
  y: z.number().finite().min(0).max(100),
  scale: z.number().finite().min(10).max(300),
  rotation: z.number().finite().min(-180).max(180),
  brightness: z.number().finite().min(-1).max(1),
  contrast: z.number().finite().min(0).max(3),
  saturation: z.number().finite().min(0).max(3),
  cropLeft: z.number().finite().min(0).max(45),
  cropRight: z.number().finite().min(0).max(45),
  cropTop: z.number().finite().min(0).max(45),
  cropBottom: z.number().finite().min(0).max(45),
  text: z.string().max(500),
  font: z.string().min(1).max(100).regex(/^[\p{L}\p{N} _-]+$/u),
  fontSize: z.number().finite().min(8).max(240),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  textStyle: textStyleSchema.optional(),
  textAnimation: textAnimationSchema.optional(),
  keyframes: z.array(keyframeSchema).max(1000).optional(),
  wordTimings: z.array(wordTimingSchema).max(500).optional(),
  textRuns: z.array(textRunSchema).max(500).optional(),
  fontId: id.nullable().optional(),
  transition: z.enum(['cut', 'fade', 'dissolve']),
  transitionDuration: z.number().finite().min(0).max(5),
  transitionOut: z.enum(['cut', 'fade']).optional(),
  transitionOutDuration: z.number().finite().min(0).max(5).optional(),
  opacity: z.number().finite().min(0).max(1).optional(),
  blendMode: z.enum(blendModes).optional(),
  exposure: z.number().finite().min(-1).max(1).optional(),
  temperature: z.number().finite().min(-1).max(1).optional(),
  vignette: z.number().finite().min(0).max(1).optional(),
  blur: z.number().finite().min(0).max(20).optional(),
  chromaKey: chromaKeySchema.optional(),
  reversed: z.boolean().optional(),
  freezeFrame: z.boolean().optional(),
  pan: z.number().finite().min(-1).max(1).optional(),
  noiseReduction: z.boolean().optional(),
});
export type Clip = z.infer<typeof clipSchema>;
export const settingsSchema = z.object({
  width: z.number().int().min(256).max(3840),
  height: z.number().int().min(256).max(2160),
  fps: z.enum(['24', '25', '30', '60']),
  aspectRatio: aspectRatioSchema.optional(),
  aspectRatioManuallyUpdated: z.boolean().optional(),
});
export const projectSchema = z.object({
  version: z.literal(1),
  id,
  name: z.string().min(1).max(100),
  media: z.array(mediaSchema).max(500),
  tracks: z.array(trackSchema).min(1).max(24),
  clips: z.array(clipSchema).max(1000),
  transitions: z.array(transitionEdgeSchema).max(1000).optional(),
  fonts: z.array(z.object({ id, name: z.string().min(1).max(100), data: z.string().min(50).max(2_800_000).regex(/^[a-zA-Z0-9+/]+={0,2}$/) })).max(10).optional(),
  settings: settingsSchema,
  selectedId: id.nullable(),
  selectedIds: z.array(id).max(1000).optional(),
  markers: z.array(markerSchema).max(500).optional(),
  inPoint: seconds.nullable().optional(),
  outPoint: seconds.nullable().optional(),
  updatedAt: z.string(),
  revision: z.number().int().min(0),
});
export type Project = z.infer<typeof projectSchema>;
export const clipPatchSchema = clipSchema
  .omit({ id: true, kind: true, mediaId: true, speed: true })
  .partial()
  .strict();
export const singleOperationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('addFont'), data: z.string().min(50).max(2_800_000).regex(/^[a-zA-Z0-9+/]+={0,2}$/), clipId: id.optional() }),
  z.object({ type: z.literal('removeFont'), fontId: id }),
  z.object({ type: z.literal('addTransition'), fromId: id, toId: id,
    effect: z.enum(transitionEffects), duration: z.number().finite().min(.25).max(5), maskMediaId: id.optional() }),
  z.object({ type: z.literal('removeTransition'), transitionId: id }),
  z.object({ type: z.literal('updateTransition'), transitionId: id,
    effect: z.enum(transitionEffects).optional(), duration: z.number().finite().min(.25).max(5).optional(), maskMediaId: id.optional() }),
  z.object({ type: z.literal('importCaptions'), cues: z.array(z.object({
    start: seconds, duration: z.number().min(1 / 60).max(86400), text: z.string().min(1).max(500),
    words: z.array(wordTimingSchema).max(500).optional(),
  })).min(1).max(1000) }),
  z.object({
    type: z.literal('addClip'),
    mediaId: id,
    trackId: id,
    start: seconds,
    duration: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal('addText'),
    trackId: id.optional(),
    start: seconds,
    text: z.string().min(1).max(500),
    duration: z
      .number()
      .min(1 / 60)
      .max(86400)
      .optional(),
  }),
  z.object({ type: z.literal('updateClip'), clipId: id, patch: clipPatchSchema }),
  z.object({ type: z.literal('splitClip'), clipId: id, time: seconds }),
  z.object({
    type: z.literal('setClipSpeed'),
    clipId: id,
    speed: z.number().finite().min(0.25).max(4),
  }),
  z.object({ type: z.literal('deleteClip'), clipId: id }),
  z.object({ type: z.literal('deleteClips'), clipIds: z.array(id).min(1).max(1000) }),
  z.object({ type: z.literal('rippleDelete'), clipId: id }),
  z.object({
    type: z.literal('moveClips'),
    clipIds: z.array(id).min(1).max(1000),
    delta: z.number().finite().min(-86400).max(86400),
  }),
  z.object({
    type: z.literal('pasteClips'),
    clipIds: z.array(id).min(1).max(1000),
    at: seconds,
  }),
  z.object({
    type: z.literal('insertFreezeFrame'),
    clipId: id,
    time: seconds,
    duration: z.number().finite().min(0.1).max(60).optional(),
  }),
  z.object({
    type: z.literal('deleteGap'),
    trackId: id,
    start: seconds,
    duration: z.number().finite().positive().max(86400),
  }),
  z.object({ type: z.literal('duplicateClip'), clipId: id }),
  z.object({ type: z.literal('detachAudio'), clipId: id }),
  z.object({
    type: z.literal('addTrack'),
    kind: z.enum(['video', 'audio', 'title']),
    name: z.string().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal('updateTrack'),
    trackId: id,
    patch: trackSchema.omit({ id: true, kind: true }).partial().strict(),
  }),
  z.object({
    type: z.literal('reorderTracks'),
    fromIndex: z.number().int().min(0).max(23),
    toIndex: z.number().int().min(0).max(23),
  }),
  z.object({ type: z.literal('deleteTrack'), trackId: id }),
  z.object({ type: z.literal('removeMedia'), mediaId: id }),
  z.object({
    type: z.literal('addMarker'),
    time: seconds,
    label: z.string().min(1).max(120),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
  z.object({
    type: z.literal('updateMarker'),
    markerId: id,
    patch: markerSchema.omit({ id: true }).partial().strict(),
  }),
  z.object({ type: z.literal('deleteMarker'), markerId: id }),
  z.object({
    type: z.literal('setRange'),
    inPoint: seconds.nullable().optional(),
    outPoint: seconds.nullable().optional(),
  }),
  z.object({ type: z.literal('rename'), name: z.string().min(1).max(100) }),
  z.object({ type: z.literal('settings'), settings: settingsSchema }),
  z.object({ type: z.literal('setAspectRatio'), ratio: aspectRatioSchema }),
  z.object({ type: z.literal('select'), clipId: id.nullable() }),
  z.object({ type: z.literal('selectMany'), clipIds: z.array(id).max(1000) }),
]);
export const operationSchema = z.union([
  singleOperationSchema,
  z.object({
    type: z.literal('batch'),
    operations: z.array(singleOperationSchema).min(1).max(200),
  }),
]);
export type Operation = z.infer<typeof operationSchema>;
export const uid = () => crypto.randomUUID();
export const defaults = (): Omit<
  Clip,
  'id' | 'kind' | 'trackId' | 'start' | 'duration' | 'in' | 'name'
> => ({
  volume: 1,
  muted: false,
  fadeIn: 0,
  fadeOut: 0,
  x: 50,
  y: 50,
  scale: 100,
  rotation: 0,
  brightness: 0,
  contrast: 1,
  saturation: 1,
  cropLeft: 0,
  cropRight: 0,
  cropTop: 0,
  cropBottom: 0,
  text: '',
  font: 'Inter',
  fontSize: 70,
  color: '#ffffff',
  transition: 'cut',
  transitionDuration: 0.5,
  transitionOut: 'cut',
  transitionOutDuration: 0.5,
});
export function emptyProject(): Project {
  return {
    version: 1,
    id: uid(),
    name: 'Untitled project',
    media: [],
    clips: [],
    selectedId: null,
    revision: 0,
    tracks: [
      { id: uid(), name: 'Titles', kind: 'title', locked: false, muted: false },
      { id: uid(), name: 'Video 1', kind: 'video', locked: false, muted: false },
      { id: uid(), name: 'Audio 1', kind: 'audio', locked: false, muted: false },
    ],
    settings: {
      width: 1920,
      height: 1080,
      fps: '30',
      aspectRatio: '16:9',
      aspectRatioManuallyUpdated: false,
    },
    updatedAt: new Date().toISOString(),
  };
}
export const projectDuration = (p: Project) =>
  Math.max(0, ...p.clips.map((c) => c.start + c.duration));
export function timelineBounds(p: Project, c: Clip) {
  const incoming = p.transitions?.find((e) => e.toId === c.id)?.duration ?? 0;
  const outgoing = p.transitions?.find((e) => e.fromId === c.id)?.duration ?? 0;
  const start = c.start + incoming / 2, end = c.start + c.duration - outgoing / 2;
  return { start, end, duration: end - start };
}
/** Explicit selection wins; otherwise target the topmost visual clip at the playhead. */
export function editingClip(p: Project, time: number): Clip | undefined {
  const selected = p.clips.find((c) => c.id === p.selectedId);
  if (selected) return selected;
  return p.clips
    .filter((c) => time >= c.start && time < c.start + c.duration)
    .sort((a, b) => {
      const aTrack = p.tracks.findIndex((t) => t.id === a.trackId);
      const bTrack = p.tracks.findIndex((t) => t.id === b.trackId);
      const aAudio = p.tracks[aTrack]?.kind === 'audio' ? 1 : 0;
      const bAudio = p.tracks[bTrack]?.kind === 'audio' ? 1 : 0;
      return aAudio - bAudio || aTrack - bTrack || b.start - a.start || a.id.localeCompare(b.id);
    })[0];
}

/** Timeline seconds and source seconds are distinct for retimed media. */
export const clipSpeed = (c: Clip) => c.speed ?? 1;
export const clipSourceDuration = (c: Clip) => (c.freezeFrame ? 0 : c.duration * clipSpeed(c));
export const clipSourceTime = (c: Clip, timelineTime: number) => {
  if (c.freezeFrame) return c.in;
  if (c.reversed) return c.in + Math.max(0, (c.duration - (timelineTime - c.start)) * clipSpeed(c));
  return c.in + (timelineTime - c.start) * clipSpeed(c);
};
export const clipAvailableDuration = (c: Clip, media: Media) =>
  c.freezeFrame ? 86400 - c.start : Math.max(0, (media.duration - c.in) / clipSpeed(c));

export function selectedClipIds(p: Project): string[] {
  if (p.selectedIds?.length) return p.selectedIds;
  return p.selectedId ? [p.selectedId] : [];
}

export function isTrackVisualVisible(p: Project, trackId: string): boolean {
  const track = p.tracks.find((t) => t.id === trackId);
  if (!track || track.muted) return false;
  const anyVisualSolo = p.tracks.some((t) => t.kind !== 'audio' && t.solo);
  return anyVisualSolo ? !!track.solo : true;
}

export function isTrackAudioAudible(p: Project, trackId: string): boolean {
  const track = p.tracks.find((t) => t.id === trackId);
  if (!track || track.muted) return false;
  const anyAudioSolo = p.tracks.some((t) => (t.kind === 'audio' || t.kind === 'video') && t.solo);
  return anyAudioSolo ? !!track.solo : true;
}

export function formatRulerTime(secondsValue: number): string {
  const total = Math.max(0, Math.round(secondsValue));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function markersToChapters(markers: Marker[]): string {
  return [...markers]
    .sort((a, b) => a.time - b.time)
    .map((m) => `${formatRulerTime(m.time)} ${m.label}`)
    .join('\n');
}

export function canSplitClip(c: Clip, time: number): boolean {
  const offset = time - c.start;
  return offset >= 1 / 60 && offset <= c.duration - 1 / 60;
}

export function trackGaps(p: Project, trackId: string) {
  const gaps: { start: number; duration: number }[] = [];
  let end = 0;
  for (const clip of p.clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.start - b.start)) {
    if (clip.start - end > 1e-7) gaps.push({ start: end, duration: clip.start - end });
    end = Math.max(end, clip.start + clip.duration);
  }
  return gaps;
}
export function validateProject(p: Project) {
  projectSchema.parse(p);
  if (
    new Set(p.clips.map((c) => c.id)).size !== p.clips.length ||
    new Set(p.tracks.map((t) => t.id)).size !== p.tracks.length ||
    new Set(p.media.map((m) => m.id)).size !== p.media.length
  )
    throw Error('IDs must be unique.');
  if (new Set((p.fonts ?? []).map((f) => f.id)).size !== (p.fonts?.length ?? 0)) throw Error('Font IDs must be unique.');
  if ((p.fonts ?? []).reduce((n, f) => n + f.data.length, 0) > 10_000_000) throw Error('The project has too much embedded font data.');
  for (const c of p.clips) {
    if (c.fontId && !p.fonts?.some((font) => font.id === c.fontId)) throw Error('The embedded title font is missing.');
    for (const assetId of [c.textStyle?.patternMediaId, c.textStyle?.maskMediaId])
      if (assetId && !p.media.some((m) => m.id === assetId && m.kind === 'image')) throw Error('Choose an imported image for the text brush or mask.');
    const t = p.tracks.find((t) => t.id === c.trackId);
    if (
      !t ||
      (t.kind === 'audio' ? c.kind !== 'audio' : c.kind === 'audio') ||
      (t.kind === 'title' && c.kind !== 'text')
    )
      throw Error('Choose a compatible track for this clip.');
    const m = p.media.find((m) => m.id === c.mediaId);
    if (c.kind !== 'text' && !m) throw Error('The source media is missing.');
    if (
      m &&
      c.kind !== 'text' &&
      c.kind !== m.kind &&
      !(m.kind === 'video' && c.kind === 'audio' && m.hasAudio)
    )
      throw Error('The clip type does not match its source media.');
    if (c.kind !== 'video' && c.kind !== 'audio' && clipSpeed(c) !== 1)
      throw Error('Playback speed applies only to video and audio clips.');
    if (m && c.kind !== 'image' && !c.freezeFrame && c.in + clipSourceDuration(c) > m.duration + 0.05)
      throw Error('The trim extends beyond the source media.');
    if (m && c.freezeFrame && c.in > m.duration + 0.05)
      throw Error('The freeze frame extends beyond the source media.');
    if (c.start + c.duration > 86400) throw Error('The timeline must be shorter than 24 hours.');
  }
  if (p.selectedId && !p.clips.some((c) => c.id === p.selectedId))
    throw Error('The selected clip does not exist.');
  if (p.selectedIds?.some((cid) => !p.clips.some((c) => c.id === cid)))
    throw Error('A selected clip does not exist.');
  if (p.inPoint != null && p.outPoint != null && p.outPoint <= p.inPoint)
    throw Error('Out point must be after In point.');
  const incoming = new Set<string>(), outgoing = new Set<string>(), edgeIds = new Set<string>();
  for (const edge of p.transitions ?? []) {
    const a = p.clips.find((c) => c.id === edge.fromId), b = p.clips.find((c) => c.id === edge.toId);
    if (!a || !b || a.id === b.id || a.kind === 'audio' || b.kind === 'audio' || a.trackId !== b.trackId)
      throw Error('Transitions need two visual clips on the same track.');
    if (incoming.has(b.id) || outgoing.has(a.id) || edgeIds.has(edge.id)) throw Error('Conflicting transition edges.');
    incoming.add(b.id); outgoing.add(a.id); edgeIds.add(edge.id);
    if (Math.abs(a.start + a.duration - edge.duration - b.start) > 1e-6 || b.duration < edge.duration || a.duration < edge.duration)
      throw Error('The transition no longer fits its clips. Remove it before changing their timing.');
    if (edge.effect === 'mask' && !p.media.some((m) => m.id === edge.maskMediaId && m.kind === 'video'))
      throw Error('Choose an imported video for the transition mask.');
  }
  return p;
}
export function applyOperation(input: Project, raw: Operation): Project {
  const op = operationSchema.parse(raw);
  if (op.type === 'batch') {
    let current = input;
    for (const sub of op.operations) current = applyOperation(current, sub);
    return current;
  }
  const timingEdit = op.type === 'updateClip' && ['start', 'duration', 'in', 'trackId'].some((key) => key in op.patch);
  const disconnect =
    timingEdit ||
    [
      'deleteClip',
      'deleteClips',
      'rippleDelete',
      'moveClips',
      'splitClip',
      'setClipSpeed',
      'deleteTrack',
      'deleteGap',
      'insertFreezeFrame',
    ].includes(op.type);
  if (disconnect) {
    const targetIds = new Set<string>(
      'clipId' in op && op.clipId ? [op.clipId] : 'clipIds' in op ? op.clipIds : []
    );
    const incident = (input.transitions ?? []).filter((edge) => {
      if (targetIds.size) return targetIds.has(edge.fromId) || targetIds.has(edge.toId);
      if ('trackId' in op) return input.clips.some((c) => (c.id === edge.fromId || c.id === edge.toId) && c.trackId === op.trackId);
      return false;
    });
    if (incident.length) {
      let detached = input;
      for (const edge of incident) detached = applyOperation(detached, { type: 'removeTransition', transitionId: edge.id });
      return applyOperation(detached, op);
    }
  }
  const p = structuredClone(input);
  const find = (clipId: string) => {
    const c = p.clips.find((c) => c.id === clipId);
    if (!c) throw Error('Clip not found.');
    if (p.tracks.find((t) => t.id === c.trackId)?.locked && op.type !== 'select')
      throw Error('Unlock the track before editing.');
    return c;
  };
  switch (op.type) {
    case 'importCaptions': {
      let t = p.tracks.find((t) => t.kind === 'title' && t.name === 'Captions' && !t.locked);
      if (!t) { t = { id: uid(), name: 'Captions', kind: 'title', muted: false, locked: false }; p.tracks.unshift(t); }
      for (const cue of op.cues) {
        if (cue.words?.some((word) => word.end > cue.duration)) throw Error('Caption word times must fit inside their cue.');
        const c: Clip = { ...defaults(), id: uid(), kind: 'text', trackId: t.id,
          name: cue.text, text: cue.text, in: 0, start: cue.start, duration: cue.duration,
          fontSize: 54, y: 85, textStyle: textStyleSchema.parse({ weight: 800, background: '#000000' }),
          wordTimings: cue.words };
        p.clips.push(c); p.selectedId = c.id;
      }
      break;
    }
    case 'addFont': {
      const font = decodeFont(op.data);
      if ((p.fonts?.length ?? 0) >= 10 || (p.fonts ?? []).reduce((n, f) => n + f.data.length, op.data.length) > 10_000_000)
        throw Error('This project has reached its embedded font limit.');
      const asset = { id: uid(), name: (font.fullName || font.familyName || 'Imported font').slice(0, 100), data: op.data };
      p.fonts ??= []; p.fonts.push(asset);
      const c = op.clipId ? find(op.clipId) : undefined;
      if (c) { if (c.kind !== 'text') throw Error('Fonts apply to text clips.'); c.fontId = asset.id; }
      break;
    }
    case 'removeFont': {
      if (!p.fonts?.some((f) => f.id === op.fontId)) throw Error('Font not found.');
      if (p.clips.some((c) => c.fontId === op.fontId)) throw Error('Choose another font on its titles before removing this font.');
      p.fonts = p.fonts.filter((f) => f.id !== op.fontId);
      break;
    }
    case 'addTransition': {
      const a = find(op.fromId), b = find(op.toId);
      if (a.id === b.id || a.trackId !== b.trackId || a.kind === 'audio' || b.kind === 'audio')
        throw Error('Choose two different visual clips on the same track.');
      if ((p.transitions ?? []).some((e) => e.fromId === a.id || e.toId === b.id))
        throw Error('Remove the existing transition on this boundary first.');
      if (Math.abs(a.start + a.duration - b.start) > 1e-6)
        throw Error('Place the two clips next to each other before adding a transition.');
      const duration = Math.min(op.duration, a.duration, b.duration);
      const inA = (p.transitions ?? []).find((e) => e.toId === a.id), outB = (p.transitions ?? []).find((e) => e.fromId === b.id);
      if ((inA && duration + inA.duration > a.duration) || (outB && duration + outB.duration > b.duration))
        throw Error('This transition would overlap a neighboring transition. Shorten it first.');
      if (duration < .25) throw Error('Each clip needs at least 0.25 seconds for a transition.');
      const ma = p.media.find((m) => m.id === a.mediaId), mb = p.media.find((m) => m.id === b.mediaId);
      const fromExtension = Math.min(duration / 2, ma && a.kind === 'video'
        ? Math.max(0, (ma.duration - a.in) / clipSpeed(a) - a.duration) : duration / 2);
      const toExtension = Math.min(duration / 2, mb && b.kind === 'video' ? b.in / clipSpeed(b) : duration / 2);
      const shift = fromExtension - duration;
      a.duration += fromExtension;
      b.duration += toExtension;
      if (b.kind === 'video') b.in = Math.max(0, b.in - toExtension * clipSpeed(b));
      b.start += shift;
      if (b.start < 0) throw Error('There is no space before the incoming clip.');
      p.transitions ??= [];
      p.transitions.push({ fromId: a.id, toId: b.id, effect: op.effect, maskMediaId: op.maskMediaId,
        id: uid(), duration, fromExtension, toExtension, shift });
      break;
    }
    case 'updateTransition': {
      const edge = p.transitions?.find((e) => e.id === op.transitionId);
      if (!edge) throw Error('Transition not found.');
      const restored = applyOperation(p, { type: 'removeTransition', transitionId: edge.id });
      return applyOperation(restored, { type: 'addTransition', fromId: edge.fromId, toId: edge.toId,
        effect: op.effect ?? edge.effect, duration: op.duration ?? edge.duration, maskMediaId: op.maskMediaId ?? edge.maskMediaId });
    }
    case 'removeTransition': {
      const edge = p.transitions?.find((e) => e.id === op.transitionId);
      if (!edge) throw Error('Transition not found.');
      const a = find(edge.fromId), b = find(edge.toId);
      a.duration -= edge.fromExtension;
      b.duration -= edge.toExtension;
      if (b.kind === 'video') b.in += edge.toExtension * clipSpeed(b);
      b.start -= edge.shift;
      p.transitions = p.transitions!.filter((e) => e.id !== edge.id);
      break;
    }
    case 'select':
      if (op.clipId) find(op.clipId);
      p.selectedId = op.clipId;
      p.selectedIds = op.clipId ? [op.clipId] : undefined;
      break;
    case 'selectMany': {
      const unique = [...new Set(op.clipIds)];
      for (const cid of unique) find(cid);
      p.selectedIds = unique.length ? unique : undefined;
      p.selectedId = unique[0] ?? null;
      break;
    }
    case 'reorderTracks': {
      if (op.fromIndex >= p.tracks.length || op.toIndex >= p.tracks.length)
        throw Error('Track index out of range.');
      if (op.fromIndex !== op.toIndex) {
        const [moved] = p.tracks.splice(op.fromIndex, 1);
        p.tracks.splice(op.toIndex, 0, moved);
      }
      break;
    }
    case 'removeMedia': {
      const exists = p.media.some((m) => m.id === op.mediaId);
      if (!exists) throw Error('Media not found.');
      const used =
        p.clips.some(
          (c) =>
            c.mediaId === op.mediaId ||
            c.textStyle?.patternMediaId === op.mediaId ||
            c.textStyle?.maskMediaId === op.mediaId
        ) || (p.transitions ?? []).some((e) => e.maskMediaId === op.mediaId);
      if (used) throw Error('Remove timeline clips using this media before removing it from the project.');
      p.media = p.media.filter((m) => m.id !== op.mediaId);
      break;
    }
    case 'addMarker': {
      p.markers ??= [];
      p.markers.push({
        id: uid(),
        time: op.time,
        label: op.label,
        color: op.color ?? '#3b82f6',
      });
      p.markers.sort((a, b) => a.time - b.time);
      break;
    }
    case 'updateMarker': {
      const m = p.markers?.find((m) => m.id === op.markerId);
      if (!m) throw Error('Marker not found.');
      Object.assign(m, op.patch);
      p.markers!.sort((a, b) => a.time - b.time);
      break;
    }
    case 'deleteMarker': {
      if (!p.markers?.some((m) => m.id === op.markerId)) throw Error('Marker not found.');
      p.markers = p.markers.filter((m) => m.id !== op.markerId);
      break;
    }
    case 'setRange': {
      if (op.inPoint !== undefined) p.inPoint = op.inPoint;
      if (op.outPoint !== undefined) p.outPoint = op.outPoint;
      if (p.inPoint != null && p.outPoint != null && p.outPoint <= p.inPoint) {
        if (op.inPoint !== undefined && op.outPoint === undefined) p.outPoint = null;
        else if (op.outPoint !== undefined && op.inPoint === undefined) p.inPoint = null;
        else throw Error('Out point must be after In point.');
      }
      break;
    }
    case 'addTrack':
      p.tracks.push({
        id: uid(),
        kind: op.kind,
        name:
          op.name ??
          `${op.kind === 'audio' ? 'Audio' : op.kind === 'title' ? 'Titles' : 'Video'} ${p.tracks.filter((t) => t.kind === op.kind).length + 1}`,
        muted: false,
        locked: false,
      });
      break;
    case 'updateTrack': {
      const t = p.tracks.find((t) => t.id === op.trackId);
      if (!t) throw Error('Track not found.');
      Object.assign(t, op.patch);
      break;
    }
    case 'deleteTrack': {
      const t = p.tracks.find((t) => t.id === op.trackId);
      if (!t) throw Error('Track not found.');
      if (t.locked) throw Error('Unlock the track first.');
      if (p.tracks.length === 1) throw Error('Keep at least one track.');
      p.tracks = p.tracks.filter((t) => t.id !== op.trackId);
      p.clips = p.clips.filter((c) => c.trackId !== op.trackId);
      p.selectedId = null;
      break;
    }
    case 'addClip': {
      const m = p.media.find((m) => m.id === op.mediaId);
      if (!m) throw Error('Media not found.');
      if (p.tracks.find((t) => t.id === op.trackId)?.locked) throw Error('Unlock the track first.');
      const c: Clip = {
        ...defaults(),
        id: uid(),
        name: m.name,
        kind: m.kind,
        mediaId: m.id,
        trackId: op.trackId,
        start: op.start,
        duration: op.duration ?? (m.kind === 'image' ? 5 : m.duration),
        in: 0,
      };
      p.clips.push(c);
      p.selectedId = c.id;
      // Missing flags belong to legacy projects: preserve their existing canvas.
      // Match on timeline placement, not library import, so unused media cannot resize it.
      if (p.settings.aspectRatioManuallyUpdated === false) {
        const ratio = matchMediaRatio([m]);
        if (ratio)
          p.settings = {
            ...p.settings,
            ...ratioResolution(ratio, 1080),
            aspectRatio: ratio,
            aspectRatioManuallyUpdated: true,
          };
      }
      break;
    }
    case 'addText': {
      let t = op.trackId
        ? p.tracks.find((t) => t.id === op.trackId)
        : p.tracks.find((t) => t.kind === 'title' && t.name !== 'Captions' && !t.locked);
      if (!t && !op.trackId) {
        t = { id: uid(), name: 'Titles', kind: 'title', locked: false, muted: false };
        p.tracks.unshift(t);
      }
      if (!t || t.locked || t.kind === 'audio')
        throw Error('Choose an unlocked title or video track.');
      const c: Clip = {
        ...defaults(),
        id: uid(),
        name: op.text,
        kind: 'text',
        trackId: t.id,
        start: op.start,
        duration: op.duration ?? 4,
        in: 0,
        text: op.text,
        textStyle: textStyleSchema.parse({}),
      };
      p.clips.push(c);
      p.selectedId = c.id;
      break;
    }
    case 'updateClip': {
      const c = find(op.clipId);
      // Preserve the end of legacy two-sided fades when editing the beginning.
      c.transitionOut = endTransition(c);
      c.transitionOutDuration ??= c.transitionDuration;
      if (op.patch.fontSize && c.textStyle && !op.patch.textStyle) {
        const ratio = op.patch.fontSize / c.fontSize;
        c.textStyle = { ...c.textStyle, outline: Math.min(20, c.textStyle.outline * ratio),
          letterSpacing: Math.max(-10, Math.min(40, c.textStyle.letterSpacing * ratio)) };
      }
      Object.assign(c, op.patch);
      if (op.patch.text !== undefined) {
        c.textRuns = c.textRuns?.filter((run) => run.end <= c.text.length);
        if (op.patch.wordTimings === undefined) c.wordTimings = undefined;
      }
      if (op.patch.text !== undefined) c.name = op.patch.text;
      const t = p.tracks.find((t) => t.id === c.trackId);
      if (t?.locked) throw Error('Unlock the destination track first.');
      break;
    }
    case 'setClipSpeed': {
      const c = find(op.clipId);
      if (c.kind !== 'video' && c.kind !== 'audio')
        throw Error('Playback speed applies only to video and audio clips.');
      c.duration = clipSourceDuration(c) / op.speed;
      c.speed = op.speed;
      break;
    }
    case 'splitClip': {
      const c = find(op.clipId);
      const offset = op.time - c.start;
      if (!canSplitClip(c, op.time)) throw Error('Place the playhead inside the clip to split it.');
      const right = {
        ...c,
        id: uid(),
        start: op.time,
        in: clipSourceTime(c, op.time),
        duration: c.duration - offset,
        fadeIn: 0,
        transition: 'cut' as const,
        transitionOut: endTransition(c),
        transitionOutDuration: c.transitionOutDuration ?? c.transitionDuration,
      };
      c.duration = offset;
      c.fadeOut = 0;
      c.transitionOut = 'cut';
      p.clips.push(right);
      p.selectedId = right.id;
      break;
    }
    case 'deleteClip':
      find(op.clipId);
      p.clips = p.clips.filter((c) => c.id !== op.clipId);
      p.selectedId = null;
      p.selectedIds = undefined;
      break;
    case 'deleteClips': {
      const toDelete = new Set(op.clipIds);
      for (const cid of toDelete) find(cid);
      p.clips = p.clips.filter((c) => !toDelete.has(c.id));
      p.selectedId = null;
      p.selectedIds = undefined;
      break;
    }
    case 'rippleDelete': {
      const c = find(op.clipId);
      const cutEnd = c.start + c.duration;
      const shift = c.duration;
      p.clips = p.clips.filter((item) => item.id !== op.clipId);
      for (const other of p.clips) {
        if (other.trackId === c.trackId && other.start >= cutEnd - 1e-6)
          other.start = Math.max(0, other.start - shift);
      }
      p.selectedId = null;
      p.selectedIds = undefined;
      break;
    }
    case 'moveClips': {
      const targets = [...new Set(op.clipIds)].map((cid) => find(cid));
      const minStart = Math.min(...targets.map((c) => c.start));
      const clampedDelta = Math.max(-minStart, op.delta);
      for (const c of targets) c.start = Math.max(0, c.start + clampedDelta);
      break;
    }
    case 'pasteClips': {
      const sources = [...new Set(op.clipIds)].map((cid) => {
        const c = p.clips.find((item) => item.id === cid);
        if (!c) throw Error('Clip not found.');
        if (p.tracks.find((t) => t.id === c.trackId)?.locked)
          throw Error('Unlock the track before pasting.');
        return c;
      });
      const earliest = Math.min(...sources.map((c) => c.start));
      const created: string[] = [];
      for (const src of sources) {
        const copy: Clip = {
          ...structuredClone(src),
          id: uid(),
          start: Math.max(0, op.at + (src.start - earliest)),
        };
        p.clips.push(copy);
        created.push(copy.id);
      }
      p.selectedId = created[0] ?? null;
      p.selectedIds = created.length ? created : undefined;
      break;
    }
    case 'insertFreezeFrame': {
      const c = find(op.clipId);
      if (c.kind !== 'video') throw Error('Freeze frame applies only to video clips.');
      if (op.time < c.start || op.time > c.start + c.duration)
        throw Error('Place the playhead inside the video clip to insert a freeze frame.');
      const hold = op.duration ?? 2;
      const frameTime = clipSourceTime(c, op.time);
      const freeze: Clip = {
        ...structuredClone(c),
        id: uid(),
        name: `${c.name} · Freeze`,
        start: op.time,
        duration: hold,
        in: frameTime,
        speed: 1,
        muted: true,
        freezeFrame: true,
        reversed: false,
        fadeIn: 0,
        fadeOut: 0,
        transition: 'cut',
        transitionOut: 'cut',
      };
      if (canSplitClip(c, op.time)) {
        const offset = op.time - c.start;
        const right: Clip = {
          ...structuredClone(c),
          id: uid(),
          start: op.time + hold,
          in: frameTime,
          duration: c.duration - offset,
          fadeIn: 0,
          transition: 'cut',
          transitionOut: endTransition(c),
          transitionOutDuration: c.transitionOutDuration ?? c.transitionDuration,
        };
        c.duration = offset;
        c.fadeOut = 0;
        c.transitionOut = 'cut';
        // Shift any clips on the same track that start at or after the original clip end
        const origEnd = c.start + offset + right.duration;
        for (const other of p.clips) {
          if (other.trackId === c.trackId && other.id !== c.id && other.start >= origEnd - 1e-6)
            other.start += hold;
        }
        p.clips.push(freeze, right);
      } else {
        freeze.start = c.start + c.duration;
        for (const other of p.clips) {
          if (other.trackId === c.trackId && other.id !== c.id && other.start >= freeze.start - 1e-6)
            other.start += hold;
        }
        p.clips.push(freeze);
      }
      p.selectedId = freeze.id;
      p.selectedIds = [freeze.id];
      break;
    }
    case 'duplicateClip': {
      const c = find(op.clipId);
      const next = { ...c, id: uid(), start: c.start + c.duration };
      p.clips.push(next);
      p.selectedId = next.id;
      break;
    }
    case 'deleteGap': {
      const track = p.tracks.find((t) => t.id === op.trackId);
      if (!track) throw Error('Track not found.');
      if (track.locked) throw Error('Unlock the track before deleting empty space.');
      const gap = trackGaps(p, op.trackId).find(
        (gap) =>
          Math.abs(gap.start - op.start) < 1e-7 && Math.abs(gap.duration - op.duration) < 1e-7
      );
      if (!gap) throw Error('That empty space has changed. Try again.');
      const end = gap.start + gap.duration;
      for (const clip of p.clips) {
        if (clip.trackId === op.trackId && clip.start >= end - 1e-7)
          clip.start = Math.max(0, clip.start - gap.duration);
      }
      break;
    }
    case 'detachAudio': {
      const c = find(op.clipId);
      const m = p.media.find((m) => m.id === c.mediaId);
      if (c.kind !== 'video' || !m?.hasAudio) throw Error('This video has no audio to detach.');
      if (c.muted) throw Error('Audio is already detached or muted.');
      let t = p.tracks.find((t) => t.kind === 'audio' && !t.locked);
      if (!t) {
        t = { id: uid(), kind: 'audio', name: 'Detached audio', locked: false, muted: false };
        p.tracks.push(t);
      }
      const audio = {
        ...c,
        id: uid(),
        kind: 'audio' as const,
        trackId: t.id,
        name: `${c.name} · audio`,
      };
      c.muted = true;
      p.clips.push(audio);
      p.selectedId = audio.id;
      break;
    }
    case 'rename':
      p.name = op.name;
      break;
    case 'setAspectRatio':
      p.settings = {
        ...p.settings,
        ...ratioResolution(op.ratio, 1080),
        aspectRatio: op.ratio,
        aspectRatioManuallyUpdated: true,
      };
      break;
    case 'settings': {
      const resized =
        p.settings.width !== op.settings.width || p.settings.height !== op.settings.height;
      p.settings = {
        ...op.settings,
        aspectRatio: ratioForDimensions(op.settings.width, op.settings.height),
        aspectRatioManuallyUpdated: resized ? true : p.settings.aspectRatioManuallyUpdated,
      };
      break;
    }
  }
  for (const c of p.clips) {
    c.fadeIn = Math.min(c.fadeIn, c.duration);
    c.fadeOut = Math.min(c.fadeOut, c.duration);
  }
  return validateProject(p);
}
export function endTransition(c: Clip): 'cut' | 'fade' {
  return c.transitionOut ?? (c.transition === 'fade' ? 'fade' : 'cut');
}
export function clipFadeDurations(c: Clip) {
  const fi = Math.min(
    c.duration,
    c.transition !== 'cut' ? Math.max(c.fadeIn, c.transitionDuration) : c.fadeIn
  );
  const fo = Math.min(
    c.duration,
    endTransition(c) === 'fade'
      ? Math.max(c.fadeOut, c.transitionOutDuration ?? c.transitionDuration)
      : c.fadeOut
  );
  return { fi, fo };
}
export function clipOpacity(c: Clip, time: number) {
  const local = time - c.start;
  const { fi, fo } = clipFadeDurations(c);
  const base = c.opacity ?? 1;
  return (
    base *
    Math.max(0, Math.min(1, fi ? local / fi : 1)) *
    Math.max(0, Math.min(1, fo ? (c.duration - local) / fo : 1))
  );
}
export const timecode = (time: number, fps = 30) => {
  const frames = Math.max(0, Math.round(time * fps));
  return `${String(Math.floor(frames / (fps * 3600))).padStart(2, '0')}:${String(Math.floor(frames / (fps * 60)) % 60).padStart(2, '0')}:${String(Math.floor(frames / fps) % 60).padStart(2, '0')}:${String(frames % fps).padStart(2, '0')}`;
};
export type Acceleration = {
  mode: 'auto' | 'cpu';
  device: number;
  name: string;
  decoding: boolean;
  filtering: boolean;
  encoding: boolean;
  thumbnails: boolean;
  hevcEncoding?: boolean;
  devices?: { id: number; name: string }[];
  reasons: Partial<Record<'decoding' | 'filtering' | 'encoding' | 'thumbnails', string>>;
  desktop?: { adapters: string[]; features: Record<string, string> };
};
export type ProcessingStatus = {
  stage?: 'preflight' | 'rendering' | 'validation' | 'preview' | 'ingestion';
  decoding: 'nvidia' | 'cpu';
  filtering: 'nvidia' | 'cpu';
  encoding: 'nvidia' | 'cpu';
  fallback: string[];
};
export type Job = {
  id: string;
  kind: 'import' | 'prepare' | 'export' | 'analysis';
  mediaId?: string;
  stage?: 'ingestion' | 'preview' | 'preflight' | 'rendering' | 'validation';
  name: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  progress: number;
  error?: string;
  result?: string;
  savedTo?: string;
  createdAt: string;
  processing?: ProcessingStatus;
  audioAnalysis?: import('./audio.js').AudioAnalysis;
};
export type EditorState = {
  recording?: import('./recording.js').RecordingState;
  project: Project;
  projectDirectory: string;
  canUndo: boolean;
  canRedo: boolean;
  jobs: Job[];
  recovered: boolean;
  ffmpegAvailable: boolean;
  acceleration: Acceleration;
  mcp: { endpoint: string; connected: boolean; lastClient?: string };
  savedAt: string;
};
