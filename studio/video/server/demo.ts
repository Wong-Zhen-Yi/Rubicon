import fs from 'node:fs';
import path from 'node:path';
import { defaults, uid, type Clip } from '../shared/model.js';
import { run, ffmpeg, importFile } from './process.js';
import { dataDir, tempDir, type EditorStore } from './store.js';

export async function seedDemo(store: EditorStore, demoDir = path.resolve('public/demo')) {
  const marker = path.join(dataDir, 'demo-initialized');
  if (fs.existsSync(marker) || process.env.VIDEO_EDITOR_NO_DEMO === '1') return;
  if (!store.ffmpegAvailable) return;
  const scenes = [
    { file: 'shore.jpg', name: '01 · The shoreline.mp4', duration: 6 },
    { file: 'ocean.jpg', name: '02 · Open water.mp4', duration: 5 },
    { file: 'forest.jpg', name: '03 · The long way home.mp4', duration: 5 },
  ];
  let start = 0;
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i],
      file = path.join(tempDir, `demo-${i}.mp4`);
    await run(ffmpeg, [
      '-y',
      '-loop',
      '1',
      '-i',
      path.join(demoDir, scene.file),
      '-vf',
      "scale=1600:-2,crop=1600:900,zoompan=z='min(zoom+0.0003,1.1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=960x540:fps=30",
      '-t',
      String(scene.duration),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '24',
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      file,
    ]);
    const m = await importFile(file, scene.name);
    store.addMedia(m, store.project.id);
    store.operate({
      type: 'addClip',
      mediaId: m.id,
      trackId: store.project.tracks.find((t) => t.kind === 'video')!.id,
      start,
    });
    start += scene.duration;
    fs.rmSync(file, { force: true });
  }
  const audio = path.join(tempDir, 'coastal-ambience.wav');
  await run(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anoisesrc=color=pink:amplitude=0.025:duration=16:sample_rate=48000',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=220:duration=16:sample_rate=48000',
    '-filter_complex',
    '[0:a]lowpass=f=900[n];[1:a]volume=0.12[t];[n][t]amix=inputs=2:normalize=0,afade=t=in:d=2,afade=t=out:st=14:d=2',
    audio,
  ]);
  const m = await importFile(audio, 'Coastal ambience.wav');
  store.addMedia(m, store.project.id);
  store.operate({
    type: 'addClip',
    mediaId: m.id,
    trackId: store.project.tracks.find((t) => t.kind === 'audio')!.id,
    start: 0,
  });
  store.operate({ type: 'addText', start: 0, duration: 6, text: 'A little further.' });
  store.operate({
    type: 'updateClip',
    clipId: store.project.selectedId!,
    patch: { font: 'Georgia', fontSize: 116, y: 55, fadeIn: 0.8, fadeOut: 0.5 },
  });
  const subtitle: Clip = {
    ...defaults(),
    id: uid(),
    kind: 'text',
    name: 'A SUMMER ON THE COAST',
    text: 'A SUMMER ON THE COAST',
    trackId: store.project.tracks.find((t) => t.kind === 'title')!.id,
    start: 0,
    duration: 6,
    in: 0,
    fontSize: 25,
    y: 43,
    fadeIn: 0.8,
    fadeOut: 0.5,
  };
  const p = structuredClone(store.project);
  p.name = 'Coastline';
  p.clips.push(subtitle);
  p.selectedId = p.clips.find((c) => c.kind === 'video')!.id;
  store.commit(p);
  store.undoStack = [];
  store.redoStack = [];
  store.persist();
  fs.rmSync(audio, { force: true });
  fs.writeFileSync(marker, '1');
}
