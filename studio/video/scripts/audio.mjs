import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { withEditor } from './lib/editor.mjs';

const help = `npm run audio -- --id MEDIA_ID [--output edited.wav]
  --start S --end S             Range in original seconds
  --gain-db DB                  -60 to +24 (use --gain-db=-6)
  --fade-in S --fade-out S      Fades in edited seconds
  --pan N                       -1 left to +1 right
  --speed N                     0.25 to 4, preserving pitch
  --noise-reduction             Reduce background noise
  --format wav|mp3|flac         Default is the output extension or WAV`;

async function main() {
  const str = { type: 'string' };
  const { values: v } = parseArgs({
    options: {
      id: str,
      start: str,
      end: str,
      'gain-db': str,
      'fade-in': str,
      'fade-out': str,
      speed: str,
      pan: str,
      'noise-reduction': { type: 'boolean' },
      format: str,
      output: str,
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) return console.log(help);
  if (!v.id) throw Error(help);
  const ext = path
    .extname(v.output ?? '')
    .slice(1)
    .toLowerCase();
  const format = v.format ?? (ext || 'wav');
  if (v.output !== undefined) {
    if (ext !== format) throw Error('Output extension must match the audio format.');
    const existing = await lstat(v.output).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (existing) throw Error('EEXIST: choose a new output file.');
  }
  const number = (key) => (v[key] === undefined ? undefined : Number(v[key]));
  await withEditor(async (call) => {
    let job = await call('edit_audio', {
      mediaId: v.id,
      start: number('start'),
      end: number('end'),
      gainDb: number('gain-db'),
      fadeIn: number('fade-in'),
      fadeOut: number('fade-out'),
      speed: number('speed'),
      pan: number('pan'),
      noiseReduction: v['noise-reduction'],
      format,
    });
    while (['queued', 'running'].includes(job.status)) {
      await sleep(350);
      job = await call('get_job', { jobId: job.id });
    }
    if (job.status !== 'done') throw Error(job.error ?? job.status);
    return { mediaId: job.result, file: job.savedTo, name: job.name };
  }, v.output);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
