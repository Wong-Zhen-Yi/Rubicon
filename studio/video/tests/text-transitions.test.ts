import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOperation,
  emptyProject,
  textStyleSchema,
  textAnimationSchema,
} from '../shared/model.js';
import { animatedClip, graphemes, renderText } from '../shared/text.js';
import { blendTransition, transitionCatalog } from '../shared/transitions.js';
import { parseCaptions, captionsToSrt } from '../shared/captions.js';
import { encodeFont } from '../shared/fonts.js';
import fs from 'node:fs';
const localFont = [
  'C:/Windows/Fonts/arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
].find((file) => fs.existsSync(file));

function pair() {
  let p = applyOperation(emptyProject(), {
    type: 'addText',
    text: 'Outgoing',
    start: 0,
    duration: 2,
  });
  p = applyOperation(p, { type: 'addText', text: 'Incoming', start: 2, duration: 2 });
  return p;
}
test('transition handles create overlap, restore timing and detach on timing edits', () => {
  const original = pair(),
    [a, b] = original.clips;
  const next = applyOperation(original, {
    type: 'addTransition',
    fromId: a.id,
    toId: b.id,
    effect: 'crossfade',
    duration: 1,
  });
  assert.equal(next.clips[0].duration, 2.5);
  assert.equal(next.clips[1].start, 1.5);
  assert.equal(next.clips[1].duration, 2.5);
  const restored = applyOperation(next, {
    type: 'removeTransition',
    transitionId: next.transitions![0].id,
  });
  assert.deepEqual(restored.clips, original.clips);
  const shorter = applyOperation(next, {
    type: 'updateTransition',
    transitionId: next.transitions![0].id,
    duration: 0.5,
    effect: 'pixelate',
  });
  assert.equal(shorter.transitions![0].duration, 0.5);
  assert.equal(shorter.transitions![0].effect, 'pixelate');
  assert.deepEqual(
    applyOperation(shorter, { type: 'removeTransition', transitionId: shorter.transitions![0].id })
      .clips,
    original.clips
  );
  const moved = applyOperation(next, { type: 'updateClip', clipId: b.id, patch: { start: 5 } });
  assert.equal(moved.transitions?.length, 0);
  assert.equal(moved.clips[0].duration, 2);
  assert.equal(moved.clips[1].start, 5);
  assert.throws(
    () =>
      applyOperation(next, {
        type: 'addTransition',
        fromId: a.id,
        toId: b.id,
        effect: 'spin',
        duration: 1,
      }),
    /existing/
  );
});
test('transition guards reject invalid pairs, locked tracks and missing mask assets', () => {
  const p = pair(),
    [a, b] = p.clips;
  assert.throws(
    () =>
      applyOperation(p, {
        type: 'addTransition',
        fromId: a.id,
        toId: a.id,
        effect: 'crossfade',
        duration: 1,
      }),
    /different/
  );
  assert.throws(
    () =>
      applyOperation(p, {
        type: 'addTransition',
        fromId: a.id,
        toId: b.id,
        effect: 'mask',
        duration: 1,
      }),
    /mask/
  );
  p.tracks[0].locked = true;
  assert.throws(
    () =>
      applyOperation(p, {
        type: 'addTransition',
        fromId: a.id,
        toId: b.id,
        effect: 'crossfade',
        duration: 1,
      }),
    /Unlock/
  );
});
test('all catalog effects preserve endpoints, alpha and deterministic intermediate frames', () => {
  const a = new Uint8Array(8 * 8 * 4),
    b = a.slice();
  for (let i = 0; i < a.length; i += 4) {
    a[i] = 255;
    a[i + 3] = 255;
    b[i + 2] = 255;
    b[i + 3] = 255;
  }
  for (const [effect] of transitionCatalog) {
    assert.deepEqual(blendTransition(a, b, 8, 8, 0, effect), a);
    assert.deepEqual(blendTransition(a, b, 8, 8, 1, effect), b);
    assert.deepEqual(
      blendTransition(a, b, 8, 8, 0.45, effect),
      blendTransition(a, b, 8, 8, 0.45, effect)
    );
  }
  const mix = blendTransition(a, b, 8, 8, 0.5, 'crossfade');
  assert.equal(mix[0], 128);
  assert.equal(mix[2], 128);
  assert.equal(mix[3], 255);
  const transparent = new Uint8Array(a.length),
    alpha = blendTransition(transparent, b, 8, 8, 0.5, 'crossfade');
  assert.equal(alpha[2], 255);
  assert.equal(alpha[3], 128);
  const mask = new Uint8Array(a.length).fill(255);
  assert.deepEqual(blendTransition(a, b, 8, 8, 0.5, 'mask', mask), b);
});
test('captions accept SRT, WebVTT and timed-word JSON and round-trip Unicode', () => {
  const source = '1\n00:00:01,250 --> 00:00:02,500\nHello 👨‍👩‍👧‍👦\nworld\n';
  const cues = parseCaptions(source);
  assert.equal(cues[0].start, 1.25);
  assert.equal(cues[0].duration, 1.25);
  assert.deepEqual(parseCaptions(captionsToSrt(cues)), cues);
  assert.equal(
    parseCaptions('WEBVTT\n\n00:01.250 --> 00:02.500 align:center\nHello')[0].duration,
    1.25
  );
  const p = applyOperation(emptyProject(), { type: 'importCaptions', cues });
  assert.equal(p.clips[0].text, cues[0].text);
  assert.equal(p.tracks[0].name, 'Captions');
  assert.equal(graphemes('👨‍👩‍👧‍👦').length, 1);
});
test('text SVG escapes input, wraps and animates; keyframes interpolate numeric values and colors', () => {
  const c = pair().clips[0];
  c.text = '<script>& Hello\nworld';
  c.textStyle = textStyleSchema.parse({ outline: 2, background: '#111111', gradient: '#ff0000' });
  c.textAnimation = textAnimationSchema.parse({ entrance: 'typewriter', spread: 'grapheme' });
  const early = renderText(c, 0, 320),
    late = renderText(c, 1, 320);
  assert.match(early.svg, /&lt;/);
  assert.doesNotMatch(early.svg, /<script>/);
  assert.notEqual(early.svg, late.svg);
  c.keyframes = [
    { property: 'x', time: 0, value: 20, interpolation: 'linear', mode: 'replace' },
    { property: 'x', time: 2, value: 80, interpolation: 'linear', mode: 'replace' },
    { property: 'color', time: 0, value: '#000000', interpolation: 'linear', mode: 'replace' },
    { property: 'color', time: 2, value: '#ffffff', interpolation: 'linear', mode: 'replace' },
  ];
  const animated = animatedClip(c, 1);
  assert.equal(animated.x, 50);
  assert.equal(animated.color, '#808080');
});
test(
  'embedded fonts persist as project data and produce standalone glyph paths',
  { skip: !localFont },
  () => {
    let p = pair();
    const data = encodeFont(fs.readFileSync(localFont!));
    p = applyOperation(p, { type: 'addFont', data, clipId: p.clips[0].id });
    assert.equal(p.fonts?.[0].data, data);
    assert.equal(p.clips[0].fontId, p.fonts?.[0].id);
    const title = renderText(p.clips[0], 0.5, 1920, p.fonts);
    assert.match(title.svg, /<path d=/);
    assert.throws(
      () => applyOperation(p, { type: 'removeFont', fontId: p.fonts![0].id }),
      /another font/
    );
    p = applyOperation(p, {
      type: 'updateClip',
      clipId: p.clips[0].id,
      patch: { font: 'Georgia', fontId: null },
    });
    assert.doesNotMatch(renderText(p.clips[0], 0.5, 1920, p.fonts).svg, /<path d=/);
    p = applyOperation(p, { type: 'removeFont', fontId: p.fonts![0].id });
    assert.equal(p.fonts?.length, 0);
  }
);
test('selected styles accumulate and repeated caption words highlight only their own timed occurrence', () => {
  const c = pair().clips[0];
  c.text = 'hello hello';
  c.textRuns = [
    { start: 0, end: 5, weight: 800 },
    { start: 0, end: 5, italic: true },
  ];
  c.wordTimings = [
    { text: 'hello', start: 0, end: 0.5 },
    { text: 'hello', start: 0.5, end: 1 },
  ];
  const title = renderText(c, 0.75, 1920);
  assert.match(title.svg, /font-weight="800" font-style="italic"/);
  assert.equal((title.svg.match(/fill="#ffe04b"/g) ?? []).length, 1);
});
