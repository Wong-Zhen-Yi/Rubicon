import { execFile } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { startHelper } from '../src/child-limits.ts';

const exec = promisify(execFile);

export async function seedFolders(root: string) {
  const movies = path.join(root, 'Movies');
  const shows = path.join(root, 'TV');
  const movieDir = path.join(movies, 'The Long Orbit (2001)');
  const episodes = path.join(shows, 'Signal Station (2002)', 'Season 1');
  const privateDir = path.join(movies, 'Hidden Sample (2003)');
  await Promise.all([movieDir, episodes, privateDir].map((dir) => mkdir(dir, { recursive: true })));
  const movie = path.join(movieDir, 'The Long Orbit.mp4');
  const episode = path.join(episodes, 'S01E01 - First Contact.mkv');
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-filter_threads', '1',
    '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=24', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '8', '-pix_fmt', 'yuv420p', '-threads', '2',
  ];
  await generate([...args, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart', movie]);
  await generate([
    ...args, '-map', '0:v:0', '-map', '1:a:0', '-map', '1:a:0', '-c:v', 'mpeg4', '-c:a', 'ac3',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fra', episode,
  ]);
  await Promise.all([
    copyFile(movie, path.join(privateDir, 'Hidden Sample.mp4')),
    generate(['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', movie, '-map', '0', '-c', 'copy', path.join(episodes, 'S01E02 - Return.mkv')]),
    writeFile(path.join(episodes, 'S01E01 - First Contact.en.srt'), '1\n00:00:00,900 --> 00:00:05,500\nSynthetic subtitle.\n'),
  ]);
  return { movies, shows, movieDir, privateDir };
}

export async function ffmpegAvailable() {
  try {
    await exec(process.env.RUBICON_FFMPEG || 'ffmpeg', ['-version'], { windowsHide: true, timeout: 3000 });
    await exec(process.env.RUBICON_FFPROBE || 'ffprobe', ['-version'], { windowsHide: true, timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function generate(args: string[]) {
  const child = await startHelper(process.env.RUBICON_FFMPEG || 'ffmpeg', args, 'ignore', { maxMs: 20_000 });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Could not generate fixture video.')));
  });
}
