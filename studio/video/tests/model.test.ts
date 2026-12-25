import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOperation,
  emptyProject,
  defaults,
  uid,
  validateProject,
  clipOpacity,
  clipFadeDurations,
  projectSchema,
  timecode,
  trackGaps,
  editingClip,
  canSplitClip,
  type Project,
} from '../shared/model.js';

function fixture(): Project {
  const p = emptyProject();
  p.media.push({
    id: 'source',
    name: 'Source.mp4',
    kind: 'video',
    file: 'source.mp4',
    duration: 10,
    width: 1920,
    height: 1080,
    size: 100,
    hasAudio: true,
  });
  return applyOperation(p, {
    type: 'addClip',
    mediaId: 'source',
    trackId: p.tracks.find((t) => t.kind === 'video')!.id,
    start: 2,
  });
}

test('editing targets explicit selection or the topmost clip at the playhead', () => {
  const p = fixture();
  const video = p.clips[0];
  p.selectedId = null;
  assert.equal(editingClip(p, 1), undefined);
  assert.equal(editingClip(p, 2)?.id, video.id);
  assert.equal(editingClip(p, 12), undefined);
  const audio = { ...video, id: uid(), trackId: p.tracks[2].id, kind: 'audio' as const };
  const title = { ...video, id: uid(), trackId: p.tracks[0].id, kind: 'text' as const };
  p.clips.push(audio, title);
  assert.equal(editingClip(p, 3)?.id, title.id);
  p.selectedId = audio.id;
  assert.equal(editingClip(p, 0)?.id, audio.id);
  p.selectedId = null;
  p.clips.push({ ...title, id: 'later', start: 3 });
  assert.equal(editingClip(p, 4)?.id, 'later');
  p.tracks[0].locked = true;
  assert.equal(editingClip(p, 4)?.id, 'later');
  assert.equal(canSplitClip(video, video.start), false);
  assert.equal(canSplitClip(video, video.start + video.duration), false);
  assert.equal(canSplitClip(video, 3), true);
  assert.equal(canSplitClip(video, video.start + 1 / 120), false);
});

test('gap detection merges overlapping clips and ignores trailing space and rounding noise', () => {
  const p = fixture();
  const trackId = p.clips[0].trackId;
  p.clips.push(
    { ...p.clips[0], id: uid(), start: 4, duration: 3 },
    { ...p.clips[0], id: uid(), start: 12, duration: 1 },
    { ...p.clips[0], id: uid(), start: 15, duration: 2 }
  );
  p.clips.reverse();
  const original = structuredClone(p);
  assert.deepEqual(trackGaps(p, trackId), [
    { start: 0, duration: 2 },
    { start: 13, duration: 2 },
  ]);
  assert.deepEqual(p, original);
  assert.deepEqual(trackGaps(p, p.tracks.find((t) => t.kind === 'audio')!.id), []);
  p.clips = [
    { ...p.clips[0], start: 0, duration: 0.1 + 0.2 },
    { ...p.clips[1], start: 0.3, duration: 1 },
  ];
  assert.deepEqual(trackGaps(p, trackId), []);
});

test('deleting a gap after splitting shifts following clips while preserving their trims and other tracks', () => {
  let p = fixture();
  const trackId = p.clips[0].trackId;
  p = applyOperation(p, { type: 'splitClip', clipId: p.selectedId!, time: 4 });
  const middleId = p.selectedId!;
  p = applyOperation(p, { type: 'splitClip', clipId: middleId, time: 6 });
  const rightId = p.selectedId!;
  p = applyOperation(p, { type: 'deleteClip', clipId: middleId });
  p = applyOperation(p, { type: 'addClip', trackId, mediaId: 'source', start: 14, duration: 2 });
  const laterId = p.selectedId!;
  p = applyOperation(p, { type: 'addText', start: 8, duration: 2, text: 'Overlay' });
  const titleId = p.selectedId!;
  const original = structuredClone(p);
  const next = applyOperation(p, { type: 'deleteGap', trackId, start: 4, duration: 2 });
  assert.deepEqual(p, original);
  assert.equal(next.clips.find((c) => c.id === rightId)!.start, 4);
  assert.equal(next.clips.find((c) => c.id === rightId)!.in, 4);
  assert.equal(next.clips.find((c) => c.id === rightId)!.duration, 6);
  assert.equal(next.clips.find((c) => c.id === laterId)!.start, 12);
  assert.deepEqual(
    next.clips.find((c) => c.id === titleId),
    p.clips.find((c) => c.id === titleId)
  );
  assert.equal(next.selectedId, p.selectedId);
  const leading = applyOperation(next, { type: 'deleteGap', trackId, start: 0, duration: 2 });
  assert.equal(leading.clips[0].start, 0);
  assert.equal(leading.clips.find((c) => c.id === rightId)!.start, 2);
});

test('gap deletion rejects locked tracks, changed gaps and occupied time atomically', () => {
  const p = fixture();
  const trackId = p.clips[0].trackId;
  const original = structuredClone(p);
  assert.throws(
    () => applyOperation(p, { type: 'deleteGap', trackId, start: 1, duration: 2 }),
    /changed/
  );
  assert.throws(
    () => applyOperation(p, { type: 'deleteGap', trackId, start: 2, duration: 1 }),
    /changed/
  );
  assert.throws(
    () => applyOperation(p, { type: 'deleteGap', trackId: 'missing', start: 0, duration: 2 }),
    /not found/
  );
  assert.deepEqual(p, original);
  const locked = applyOperation(p, { type: 'updateTrack', trackId, patch: { locked: true } });
  assert.throws(
    () => applyOperation(locked, { type: 'deleteGap', trackId, start: 0, duration: 2 }),
    /Unlock/
  );
  const next = applyOperation(p, { type: 'deleteGap', trackId, start: 0, duration: 2 });
  assert.throws(
    () => applyOperation(next, { type: 'deleteGap', trackId, start: 0, duration: 2 }),
    /changed/
  );
});
test('split preserves timeline and source boundaries without mutating the input', () => {
  const p = fixture(),
    original = structuredClone(p);
  const next = applyOperation(p, { type: 'splitClip', clipId: p.selectedId!, time: 6 });
  assert.deepEqual(p, original);
  assert.equal(next.clips.length, 2);
  const [left, right] = next.clips;
  assert.equal(left.duration, 4);
  assert.equal(right.start, 6);
  assert.equal(right.in, 4);
  assert.equal(right.duration, 6);
  assert.equal(left.start + left.duration, right.start);
  assert.equal(left.in + left.duration, right.in);
});
test('out-of-source trims and incompatible or locked destinations fail atomically', () => {
  const p = fixture();
  assert.throws(
    () => applyOperation(p, { type: 'updateClip', clipId: p.selectedId!, patch: { duration: 11 } }),
    /beyond/
  );
  assert.throws(
    () =>
      applyOperation(p, {
        type: 'updateClip',
        clipId: p.selectedId!,
        patch: { trackId: p.tracks.find((t) => t.kind === 'audio')!.id },
      }),
    /compatible/
  );
  const locked = applyOperation(p, {
    type: 'updateTrack',
    trackId: p.clips[0].trackId,
    patch: { locked: true },
  });
  assert.throws(
    () => applyOperation(locked, { type: 'deleteClip', clipId: p.selectedId! }),
    /Unlock/
  );
  assert.equal(
    applyOperation(locked, { type: 'select', clipId: p.selectedId! }).selectedId,
    p.selectedId
  );
});
test('detach copies trim, fades, timing and volume; mutes only the original video', () => {
  const p = fixture();
  const next = applyOperation(p, { type: 'detachAudio', clipId: p.selectedId! });
  assert.equal(next.clips[0].muted, true);
  assert.equal(next.clips[1].kind, 'audio');
  assert.equal(next.clips[1].muted, false);
  assert.equal(next.clips[1].duration, next.clips[0].duration);
  assert.equal(next.clips[1].mediaId, next.clips[0].mediaId);
  assert.throws(
    () => applyOperation(next, { type: 'detachAudio', clipId: p.selectedId! }),
    /already/
  );
});
test('duplicate appends to clip end and delete clears selection', () => {
  const p = fixture(),
    next = applyOperation(p, { type: 'duplicateClip', clipId: p.selectedId! });
  assert.equal(next.clips[1].start, 12);
  assert.notEqual(next.clips[1].id, next.clips[0].id);
  const deleted = applyOperation(next, { type: 'deleteClip', clipId: next.selectedId! });
  assert.equal(deleted.clips.length, 1);
  assert.equal(deleted.selectedId, null);
});
test('invalid projects, duplicate identifiers and unknown clip properties are rejected', () => {
  const p = fixture();
  p.clips.push({ ...p.clips[0] });
  assert.throws(() => validateProject(p), /unique/);
  assert.throws(() =>
    applyOperation(fixture(), {
      type: 'updateClip',
      clipId: 'x',
      patch: { injected: 'value' },
    } as any)
  );
});
test('fade and dissolve opacity uses clip-local time; timecode rolls over frame boundaries', () => {
  const c = {
    ...defaults(),
    id: uid(),
    name: 'Title',
    trackId: 'titles',
    kind: 'text' as const,
    start: 2,
    duration: 4,
    in: 0,
    fadeIn: 1,
    fadeOut: 1,
  };
  assert.equal(clipOpacity(c, 2), 0);
  assert.equal(clipOpacity(c, 2.5), 0.5);
  assert.equal(clipOpacity(c, 4), 1);
  assert.equal(clipOpacity(c, 5.5), 0.5);
  assert.equal(timecode(59 + 29 / 30), '00:00:59:29');
  assert.equal(timecode(60), '00:01:00:00');
});

test('beginning and end transitions keep independent styles and durations', () => {
  let p = fixture();
  const clipId = p.selectedId!;
  const patch = (patch: Parameters<typeof applyOperation>[1] & { type: 'updateClip' }) => {
    p = applyOperation(p, patch);
    return p.clips[0];
  };
  let c = patch({
    type: 'updateClip',
    clipId,
    patch: { transition: 'fade', transitionDuration: 2 },
  });
  assert.equal(clipOpacity(c, 2.5), 0.25);
  assert.equal(clipOpacity(c, 11.5), 1);
  c = patch({
    type: 'updateClip',
    clipId,
    patch: { transitionOut: 'fade', transitionOutDuration: 1 },
  });
  assert.deepEqual(clipFadeDurations(c), { fi: 2, fo: 1 });
  assert.equal(clipOpacity(c, 11.5), 0.5);
  c = patch({ type: 'updateClip', clipId, patch: { transition: 'cut' } });
  assert.equal(clipOpacity(c, 2), 1);
  assert.equal(clipOpacity(c, 11.5), 0.5);
  c = patch({
    type: 'updateClip',
    clipId,
    patch: { transition: 'dissolve', transitionDuration: 0.5 },
  });
  assert.deepEqual(clipFadeDurations(c), { fi: 0.5, fo: 1 });
  assert.deepEqual(projectSchema.parse(JSON.parse(JSON.stringify(p))).clips[0], c);
  c.duration = 0.25;
  assert.deepEqual(clipFadeDurations(c), { fi: 0.25, fo: 0.25 });
});

test('legacy fades retain both edges when a beginning transition changes', () => {
  const p = fixture();
  const c = p.clips[0];
  delete c.transitionOut;
  delete c.transitionOutDuration;
  c.transition = 'fade';
  c.transitionDuration = 2;
  assert.deepEqual(clipFadeDurations(projectSchema.parse(p).clips[0]), { fi: 2, fo: 2 });
  const next = applyOperation(p, {
    type: 'updateClip',
    clipId: c.id,
    patch: { transition: 'cut', transitionDuration: 0.5 },
  });
  assert.deepEqual(clipFadeDurations(next.clips[0]), { fi: 0, fo: 2 });
});

test('splitting retains transitions only at the original outer edges', () => {
  for (const legacy of [false, true]) {
    const p = fixture();
    const c = p.clips[0];
    c.transition = 'fade';
    c.transitionDuration = 1;
    c.transitionOut = 'fade';
    c.transitionOutDuration = 2;
    if (legacy) {
      delete c.transitionOut;
      delete c.transitionOutDuration;
    }
    const [left, right] = applyOperation(p, { type: 'splitClip', clipId: c.id, time: 6 }).clips;
    assert.deepEqual(clipFadeDurations(left), { fi: 1, fo: 0 });
    assert.deepEqual(clipFadeDurations(right), { fi: 0, fo: legacy ? 1 : 2 });
  }
});
