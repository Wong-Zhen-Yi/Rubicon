import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  aspectRatios,
  ratioResolution,
  nearestAspectRatio,
  matchMediaRatio,
  mediaDisplayDimensions,
} from '../shared/aspect-ratio.js';
import { applyOperation, emptyProject, projectSchema, type Media } from '../shared/model.js';
import { exportSettings } from '../shared/export.js';

test('all seven ratios use the report resolution table and explicit exceptions', () => {
  const expected = [
    [1920, 1080],
    [1080, 1920],
    [1080, 1080],
    [2520, 1080],
    [1080, 1350],
    [1080, 1620],
    [1440, 1080],
  ];
  aspectRatios.forEach((ratio, i) => {
    assert.deepEqual(ratioResolution(ratio.key, 1080), {
      width: expected[i][0],
      height: expected[i][1],
    });
    for (const resolution of ['480', '720', '1080', '2160'] as const) {
      const output = exportSettings(
        { width: ratio.width, height: ratio.height },
        { resolution, fps: '30', quality: 'balanced' }
      );
      assert.deepEqual(
        { width: output.width, height: output.height },
        ratioResolution(ratio.key, Number(resolution))
      );
      assert.equal(output.width % 2, 0);
      assert.equal(output.height % 2, 0);
    }
  });
  assert.deepEqual(ratioResolution('16:9', 480), { width: 852, height: 480 });
  assert.deepEqual(ratioResolution('1:1', 480), { width: 540, height: 540 });
  assert.deepEqual(ratioResolution('9:16', 480), { width: 540, height: 960 });
  assert.deepEqual(ratioResolution('21:9', 2160), { width: 3840, height: 1644 });
  assert.throws(() => ratioResolution('16:9', 481), /even/);
});

test('matching uses relative error, supplied-asset votes, stable ties and valid display metadata', () => {
  assert.equal(nearestAspectRatio(0, 1), '16:9');
  assert.equal(nearestAspectRatio(Infinity, 1), '16:9');
  assert.equal(nearestAspectRatio(100, 1), '16:9');
  assert.equal(nearestAspectRatio(1080, 1920), '9:16');
  assert.equal(nearestAspectRatio(1440, 1080), '4:3');
  const portrait = { kind: 'video', width: 1080, height: 1920 };
  const square = { kind: 'image', width: 1000, height: 1000 };
  assert.equal(matchMediaRatio([portrait, square]), '9:16');
  assert.equal(matchMediaRatio([square, portrait]), '1:1');
  assert.equal(matchMediaRatio([portrait, square, square]), '1:1');
  assert.equal(
    matchMediaRatio([
      { kind: 'audio', width: 1920, height: 1080 },
      { ...square, width: NaN },
    ]),
    undefined
  );
  const rotated = mediaDisplayDimensions({ width: 1920, height: 1080, rotation: -90 });
  assert.equal(nearestAspectRatio(rotated.width, rotated.height), '9:16');
  const anamorphic = mediaDisplayDimensions({
    width: 720,
    height: 576,
    sampleAspectRatio: '16:15',
  });
  assert.equal(nearestAspectRatio(anamorphic.width, anamorphic.height), '4:3');
  assert.deepEqual(
    mediaDisplayDimensions({ width: 1920, height: 1080, sampleAspectRatio: '0:0' }),
    { width: 1920, height: 1080 }
  );
});

const media: Media = {
  id: 'portrait',
  name: 'Portrait',
  kind: 'video',
  file: 'portrait.mp4',
  width: 1080,
  height: 1920,
  hasAudio: false,
  duration: 5,
  size: 1,
};
function projectWithMedia() {
  const p = emptyProject();
  p.media.push(media);
  return p;
}
function place(p: ReturnType<typeof emptyProject>) {
  return applyOperation(p, {
    type: 'addClip',
    mediaId: media.id,
    trackId: p.tracks[1].id,
    start: 0,
  });
}

test('first visual placement matches once; manual choices and legacy projects retain their canvas', () => {
  const p = projectWithMedia();
  const matched = place(p);
  assert.equal(matched.settings.aspectRatio, '9:16');
  assert.equal(matched.settings.aspectRatioManuallyUpdated, true);
  assert.equal(p.settings.aspectRatioManuallyUpdated, false);
  const chosen = applyOperation(p, { type: 'setAspectRatio', ratio: '16:9' });
  assert.equal(
    place(chosen).settings.aspectRatio,
    '16:9',
    'Choosing the current ratio also disables matching'
  );
  const legacy = projectWithMedia();
  delete legacy.settings.aspectRatio;
  delete legacy.settings.aspectRatioManuallyUpdated;
  assert.deepEqual(place(projectSchema.parse(legacy)).settings, legacy.settings);
  const fpsOnly = applyOperation(p, { type: 'settings', settings: { ...p.settings, fps: '60' } });
  assert.equal(place(fpsOnly).settings.aspectRatio, '9:16');
  const resized = applyOperation(p, {
    type: 'settings',
    settings: { width: 1440, height: 1080, fps: '30' },
  });
  assert.equal(place(resized).settings.aspectRatio, '4:3');
  const changed = applyOperation(matched, { type: 'setAspectRatio', ratio: '4:5' });
  assert.deepEqual(changed.clips, matched.clips);
  assert.deepEqual(changed.media, matched.media);
  assert.throws(() => applyOperation(p, { type: 'setAspectRatio', ratio: '3:7' } as any));
});

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-ratio-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { EditorStore } = await import('../server/store.js');
after(() => fs.rm(directory, { recursive: true, force: true }));

test('ratio and matching flag survive undo/redo and autosave reload', () => {
  const store = new EditorStore();
  store.operate({ type: 'setAspectRatio', ratio: '21:9' });
  assert.equal(store.project.settings.aspectRatio, '21:9');
  store.undo();
  assert.equal(store.project.settings.aspectRatio, '16:9');
  assert.equal(store.project.settings.aspectRatioManuallyUpdated, false);
  store.redo();
  const reopened = new EditorStore();
  assert.equal(reopened.project.settings.aspectRatio, '21:9');
  assert.equal(reopened.project.settings.aspectRatioManuallyUpdated, true);
});
