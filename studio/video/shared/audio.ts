import {
  clipSourceDuration,
  clipSpeed,
  isTrackAudioAudible,
  projectDuration,
  type Clip,
  type Project,
} from './model.js';

export type AudioMeasurement = {
  integrated: number | null;
  truePeak: number | null;
  range: number | null;
};
export type AudioAnalysis = {
  projectId: string;
  signature: string;
  mix: AudioMeasurement;
  clips: (AudioMeasurement & { clipId: string; signature: string })[];
};

export function audibleClips(project: Project) {
  return project.clips.filter(
    (clip) =>
      (clip.kind === 'audio' || clip.kind === 'video') &&
      !clip.muted &&
      !clip.freezeFrame &&
      isTrackAudioAudible(project, clip.trackId) &&
      project.media.find((media) => media.id === clip.mediaId)?.hasAudio
  );
}

export function clipAudioSignature(project: Project, clip: Clip) {
  return JSON.stringify([
    clip.id,
    project.media.find((media) => media.id === clip.mediaId)?.file,
    clip.in,
    clip.duration,
    clipSpeed(clip),
    clip.volume,
    clip.fadeIn,
    clip.fadeOut,
    clip.muted,
    !!clip.reversed,
    clip.pan ?? 0,
    !!clip.noiseReduction,
    isTrackAudioAudible(project, clip.trackId),
  ]);
}

export function audioSignature(project: Project) {
  return JSON.stringify([
    project.id,
    projectDuration(project),
    audibleClips(project).map((clip) => [clip.start, clipAudioSignature(project, clip)]),
  ]);
}

// The same trim, pitch-preserving speed, gain and fades are used by export and measurement.
export function clipAudioFilters(clip: Clip, delay = true): string[] {
  return [
    ...audioFilters(clip, clipSourceDuration(clip), clipSpeed(clip)),
    ...(delay ? [`adelay=${Math.round(clip.start * 1000)}:all=1`] : []),
  ];
}

export function audioFilters(
  clip: Pick<
    Clip,
    'duration' | 'volume' | 'fadeIn' | 'fadeOut' | 'pan' | 'noiseReduction' | 'reversed'
  >,
  sourceDuration: number,
  speed: number
) {
  const tempo: string[] = [];
  while (speed < 0.5) {
    tempo.push('atempo=0.5');
    speed /= 0.5;
  }
  while (speed > 2) {
    tempo.push('atempo=2');
    speed /= 2;
  }
  if (speed !== 1) tempo.push(`atempo=${speed}`);
  const pan = clip.pan ?? 0;
  const panFilter =
    pan !== 0
      ? [
          `pan=stereo|c0=${Math.min(1, 1 - pan).toFixed(3)}*c0|c1=${Math.min(1, 1 + pan).toFixed(3)}*c1`,
        ]
      : [];
  return [
    `atrim=start=0:duration=${sourceDuration}`,
    'asetpts=PTS-STARTPTS',
    ...(clip.reversed ? ['areverse'] : []),
    ...tempo,
    'aresample=48000',
    'aformat=channel_layouts=stereo',
    ...(clip.noiseReduction ? ['afftdn=nf=-25'] : []),
    ...panFilter,
    `volume=${clip.volume}`,
    ...(clip.fadeIn ? [`afade=t=in:st=0:d=${Math.min(clip.duration, clip.fadeIn)}`] : []),
    ...(clip.fadeOut
      ? [
          `afade=t=out:st=${Math.max(0, clip.duration - clip.fadeOut)}:d=${Math.min(clip.duration, clip.fadeOut)}`,
        ]
      : []),
  ];
}

export function suggestedAudioVolume(
  volume: number,
  measurement: AudioMeasurement,
  target: number
) {
  if (
    volume <= 0 ||
    measurement.integrated === null ||
    measurement.truePeak === null ||
    !Number.isFinite(target)
  )
    return null;
  const requestedDb = target - measurement.integrated;
  const gainDb = Math.min(requestedDb, -1 - measurement.truePeak, 20 * Math.log10(2 / volume));
  return { volume: volume * 10 ** (gainDb / 20), gainDb, limited: gainDb < requestedDb - 0.05 };
}
