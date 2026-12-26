// Which subtitles a video starts with (web/subtitle-choice.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';

const load = (file: string): Promise<any> => import(new URL(`../web/${file}`, import.meta.url).href);
const { autoSubtitle } = await load('subtitle-choice.js');
const { baseLanguage } = await load('languages.js');

const track = (key: string, language: string | null, more = {}) =>
  ({ key, language, kind: 'text', forced: false, default: false, ...more });
const start = (tracks: object[], audio: string | null, language?: string | null, forced = true) =>
  autoSubtitle(tracks, audio, { language, forced })?.key ?? null;

test('language codes are compared by language, not by spelling', () => {
  assert.deepEqual(['eng', 'en', 'EN', 'en-US', 'fra', 'fre', 'und', '', null, undefined, 'xyz'].map(baseLanguage),
    ['en', 'en', 'en', 'en', 'fr', 'fr', null, null, null, null, 'xyz']);
});

test('forced subtitles for the audio come on without being asked', () => {
  const tracks = [track('full', 'eng'), track('fr', 'fre', { forced: true }), track('en', 'en', { forced: true })];
  assert.equal(start(tracks, 'eng'), 'en', 'whichever way each one spells the language');
  assert.equal(start(tracks, 'fra'), 'fr');
  assert.equal(start(tracks, 'jpn'), null, 'not for audio they were not made for');
  assert.equal(start(tracks, 'eng', null), 'en', 'also after choosing Off for full subtitles');
  assert.equal(start(tracks, 'eng', null, false), null, 'but not after turning forced ones off');
});

test('forced subtitles without a language belong to the file, and text beats pictures', () => {
  assert.equal(start([track('a', null, { forced: true })], 'eng'), 'a');
  assert.equal(start([track('a', 'und', { forced: true })], null), 'a');
  assert.equal(start([track('a', 'fre', { forced: true })], null), null);
  const pictures = track('pgs', 'eng', { forced: true, kind: 'bitmap' });
  assert.equal(start([pictures], 'eng'), 'pgs');
  assert.equal(start([pictures, track('srt', 'eng', { forced: true })], 'eng'), 'srt');
  assert.equal(start([track('none', null, { forced: true }), pictures], 'eng'), 'pgs', 'a named language beats an unnamed one');
});

test('the language chosen before comes first, and forced ones fill in when a video lacks it', () => {
  const tracks = [track('en', 'en', { forced: true }), track('full', 'en'), track('es', 'spa')];
  assert.equal(start(tracks, 'eng', 'eng'), 'full');
  assert.equal(start(tracks, 'eng', 'spa'), 'es');
  assert.equal(start(tracks, 'eng', 'jpn'), 'en');
  assert.equal(start([track('x', null)], 'eng', 'und'), 'x');
  assert.equal(start([track('pgs', 'spa', { kind: 'bitmap' })], 'eng', 'spa'), null, 'pictures are never burned in for a full track');
});

test('a default track comes on only when it translates the audio and nobody has chosen', () => {
  const tracks = [track('en', 'eng', { default: true }), track('ja', 'jpn')];
  assert.equal(start(tracks, 'jpn'), 'en');
  assert.equal(start(tracks, 'eng'), null, 'many files mark their first track as default');
  assert.equal(start(tracks, null), null);
  assert.equal(start(tracks, 'jpn', null), null, 'Off stays off');
  assert.equal(start([track('en', 'eng', { default: true, kind: 'bitmap' })], 'jpn'), null);
});
