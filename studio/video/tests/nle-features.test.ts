import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOperation,
  clipOpacity,
  clipSourceTime,
  emptyProject,
  formatRulerTime,
  isTrackAudioAudible,
  isTrackVisualVisible,
  markersToChapters,
  selectedClipIds,
  type Project,
} from '../shared/model.js';
import { audibleClips, clipAudioFilters } from '../shared/audio.js';

function baseProject(): Project {
  const p = emptyProject();
  p.media.push(
    {
      id: 'vid1',
      name: 'Clip1.mp4',
      kind: 'video',
      file: 'vid1.mp4',
      duration: 12,
      width: 1920,
      height: 1080,
      size: 1000,
      hasAudio: true,
    },
    {
      id: 'unused1',
      name: 'Unused.png',
      kind: 'image',
      file: 'unused1.png',
      duration: 10,
      width: 1920,
      height: 1080,
      size: 500,
      hasAudio: false,
    }
  );
  return applyOperation(p, {
    type: 'addClip',
    mediaId: 'vid1',
    trackId: p.tracks.find((t) => t.kind === 'video')!.id,
    start: 0,
    duration: 6,
  });
}

test('formatRulerTime handles seconds, minutes, and hours cleanly', () => {
  assert.equal(formatRulerTime(0), '00:00');
  assert.equal(formatRulerTime(59), '00:59');
  assert.equal(formatRulerTime(65), '01:05');
  assert.equal(formatRulerTime(3661), '01:01:01');
});

test('markers and YouTube chapter formatting work and stay sorted', () => {
  let p = baseProject();
  p = applyOperation(p, { type: 'addMarker', time: 75, label: 'Deep Dive' });
  p = applyOperation(p, { type: 'addMarker', time: 0, label: 'Intro' });
  assert.equal(p.markers?.length, 2);
  assert.equal(p.markers![0].label, 'Intro');
  assert.equal(markersToChapters(p.markers!), '00:00 Intro\n01:15 Deep Dive');

  const id = p.markers![1].id;
  p = applyOperation(p, { type: 'updateMarker', markerId: id, patch: { label: 'Main Topic' } });
  assert.equal(p.markers![1].label, 'Main Topic');
  p = applyOperation(p, { type: 'deleteMarker', markerId: id });
  assert.equal(p.markers?.length, 1);
});

test('multi-selection, group move, paste, deleteClips, and rippleDelete', () => {
  let p = baseProject();
  const trackId = p.tracks.find((t) => t.kind === 'video')!.id;
  p = applyOperation(p, { type: 'addClip', mediaId: 'vid1', trackId, start: 6, duration: 4 });
  const [c1, c2] = p.clips;
  p = applyOperation(p, { type: 'selectMany', clipIds: [c1.id, c2.id] });
  assert.deepEqual(selectedClipIds(p), [c1.id, c2.id]);

  p = applyOperation(p, { type: 'moveClips', clipIds: [c1.id, c2.id], delta: 2 });
  assert.equal(p.clips.find((c) => c.id === c1.id)!.start, 2);
  assert.equal(p.clips.find((c) => c.id === c2.id)!.start, 8);

  p = applyOperation(p, { type: 'pasteClips', clipIds: [c1.id, c2.id], at: 20 });
  assert.equal(p.clips.length, 4);
  assert.equal(selectedClipIds(p).length, 2);

  // Ripple delete c1 (start 2, duration 6) should shift c2 left by 6 (8 -> 2)
  p = applyOperation(p, { type: 'rippleDelete', clipId: c1.id });
  assert.equal(p.clips.find((c) => c.id === c1.id), undefined);
  assert.equal(p.clips.find((c) => c.id === c2.id)!.start, 2);

  // Batch delete remaining selected clips
  const remaining = p.clips.map((c) => c.id);
  p = applyOperation(p, { type: 'deleteClips', clipIds: remaining });
  assert.equal(p.clips.length, 0);
});

test('track solo and reordering control visibility and audibility', () => {
  let p = baseProject();
  p = applyOperation(p, { type: 'addTrack', kind: 'video', name: 'Video 2' });
  const v1 = p.tracks.find((t) => t.name === 'Video 1')!;
  const v2 = p.tracks.find((t) => t.name === 'Video 2')!;
  assert.equal(isTrackVisualVisible(p, v1.id), true);
  assert.equal(audibleClips(p).length, 1);

  // Solo Video 2 -> Video 1 becomes hidden and inaudible
  p = applyOperation(p, { type: 'updateTrack', trackId: v2.id, patch: { solo: true } });
  assert.equal(isTrackVisualVisible(p, v1.id), false);
  assert.equal(isTrackVisualVisible(p, v2.id), true);
  assert.equal(isTrackAudioAudible(p, v1.id), false);
  assert.equal(audibleClips(p).length, 0);

  // Reorder tracks
  const origFirst = p.tracks[0].id;
  p = applyOperation(p, { type: 'reorderTracks', fromIndex: 0, toIndex: 1 });
  assert.equal(p.tracks[1].id, origFirst);
});

test('insertFreezeFrame splits clip and holds frame without audio', () => {
  let p = baseProject();
  const clip = p.clips[0];
  p = applyOperation(p, { type: 'insertFreezeFrame', clipId: clip.id, time: 2, duration: 3 });
  assert.equal(p.clips.length, 3);
  const freeze = p.clips.find((c) => c.freezeFrame)!;
  assert.equal(freeze.start, 2);
  assert.equal(freeze.duration, 3);
  assert.equal(freeze.in, 2);
  assert.equal(clipSourceTime(freeze, 4.5), 2);
  // Right half starts at 2 + 3 = 5
  const right = p.clips.find((c) => c.start === 5)!;
  assert.equal(right.duration, 4);
  assert.equal(right.in, 2);
});

test('batch operation executes atomically and removeMedia protects in-use assets', () => {
  let p = baseProject();
  p = applyOperation(p, {
    type: 'batch',
    operations: [
      { type: 'setRange', inPoint: 1, outPoint: 5 },
      { type: 'addMarker', time: 1, label: 'Start' },
      { type: 'removeMedia', mediaId: 'unused1' },
    ],
  });
  assert.equal(p.inPoint, 1);
  assert.equal(p.outPoint, 5);
  assert.equal(p.markers?.length, 1);
  assert.equal(p.media.length, 1);

  assert.throws(() => applyOperation(p, { type: 'removeMedia', mediaId: 'vid1' }));
});

test('extended visual & audio properties validate and emit expected audio filters', () => {
  let p = baseProject();
  const id = p.clips[0].id;
  p = applyOperation(p, {
    type: 'updateClip',
    clipId: id,
    patch: {
      opacity: 0.5,
      blendMode: 'screen',
      exposure: 0.25,
      temperature: -0.3,
      vignette: 0.4,
      blur: 3,
      chromaKey: { enabled: true, color: '#00b140', similarity: 0.2, blend: 0.1 },
      reversed: true,
      pan: -0.5,
      noiseReduction: true,
    },
  });
  const clip = p.clips[0];
  assert.equal(clipOpacity(clip, 3), 0.5);
  assert.equal(clipSourceTime(clip, 1), 5); // reversed: 6 - 1 = 5
  const filters = clipAudioFilters(clip, false);
  assert.ok(filters.includes('areverse'));
  assert.ok(filters.includes('afftdn=nf=-25'));
  assert.ok(filters.some((f) => f.startsWith('pan=stereo|')));
});
