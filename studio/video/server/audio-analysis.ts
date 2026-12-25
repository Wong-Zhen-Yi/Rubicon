import path from 'node:path';
import {
  audibleClips,
  audioSignature,
  clipAudioSignature,
  clipAudioFilters,
  type AudioAnalysis,
  type AudioMeasurement,
} from '../shared/audio.js';
import {
  clipSourceDuration,
  projectDuration,
  validateProject,
  type Clip,
  type Project,
} from '../shared/model.js';
import { run, ffmpeg } from './process.js';
import { mediaDir } from './store.js';

export function parseAudioMeasurement(output: string): AudioMeasurement {
  const json = output.match(/\{\s*"input_i"[\s\S]*?\}/g)?.at(-1);
  if (!json) throw Error('FFmpeg did not return audio measurements.');
  const data = JSON.parse(json);
  const value = (key: string) => {
    if (typeof data[key] !== 'string') throw Error('Invalid audio measurement.');
    const number = Number(data[key]);
    return Number.isFinite(number) ? number : null;
  };
  const integrated = value('input_i');
  return {
    integrated,
    truePeak: value('input_tp'),
    range: integrated === null ? null : value('input_lra'),
  };
}

export async function analyzeProjectAudio(
  project: Project,
  signal: AbortSignal,
  progress: (value: number) => void
): Promise<AudioAnalysis> {
  project = structuredClone(project);
  validateProject(project);
  const clips = audibleClips(project).sort((a, b) => a.start - b.start);
  if (!clips.length) throw Error('Add an unmuted clip with audio to measure the timeline.');
  const duration = projectDuration(project);
  const totalDuration = duration + clips.reduce((sum, clip) => sum + clip.duration, 0);
  let completedDuration = 0;
  let lastProgress = -1;
  const reportProgress = (seconds: number) => {
    const value = Math.min(99, Math.floor(((completedDuration + seconds) / totalDuration) * 100));
    if (value > lastProgress) {
      lastProgress = value;
      progress(value);
    }
  };
  const measure = async (sources: Clip[], mixed: boolean) => {
    const length = mixed ? duration : sources[0].duration;
    const args = [
      '-hide_banner',
      '-nostdin',
      '-nostats',
      '-filter_complex_threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      `anullsrc=r=48000:cl=stereo:d=${length}`,
    ];
    const filters: string[] = [];
    sources.forEach((clip, index) => {
      const media = project.media.find((media) => media.id === clip.mediaId)!;
      args.push(
        '-threads',
        '2',
        '-ss',
        String(clip.in),
        '-t',
        String(clipSourceDuration(clip)),
        '-i',
        path.join(mediaDir, media.file)
      );
      filters.push(`[${index + 1}:a:0]${clipAudioFilters(clip, mixed).join(',')}[a${index}]`);
    });
    const labels = sources.map((_, index) => `[a${index}]`).join('');
    filters.push(
      `[0:a]${labels}amix=inputs=${sources.length + 1}:duration=first:normalize=0,atrim=duration=${length},loudnorm=print_format=json[out]`
    );
    args.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[out]',
      '-t',
      String(length),
      '-progress',
      'pipe:1',
      '-f',
      'null',
      '-'
    );
    let output = '',
      status = '';
    await run(
      ffmpeg,
      args,
      signal,
      (chunk) => {
        status = (status + chunk).slice(-2000);
        const time = [...status.matchAll(/out_time_us=(\d+)\r?\n/g)].at(-1);
        if (time) reportProgress(Math.min(length, Number(time[1]) / 1000000));
      },
      {
        stderr: (chunk) => {
          output = (output + chunk).slice(-12000);
        },
      }
    );
    const measurement = parseAudioMeasurement(output);
    completedDuration += length;
    reportProgress(0);
    return measurement;
  };
  const mix = await measure(clips, true);
  const results: AudioAnalysis['clips'] = [];
  for (const clip of clips) {
    const measurement = await measure([clip], false);
    results.push({ ...measurement, clipId: clip.id, signature: clipAudioSignature(project, clip) });
  }
  return { projectId: project.id, signature: audioSignature(project), mix, clips: results };
}
