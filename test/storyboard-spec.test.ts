import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { BoardError, parseBoard } from '../src/storyboard/spec.ts';
import { cameraAxes, placeCamera, project } from '../web/board-frame.js';

const board = (extra: object = {}, shot: object = {}) => ({
  models: { hero: 'hero.glb', other: { file: 'other.glb' } },
  shots: [{ id: 'one', figures: ['hero'], ...shot }],
  ...extra,
});
const problems = (input: unknown): string[] => {
  try {
    parseBoard(input, '/boards');
  } catch (err) {
    assert.ok(err instanceof BoardError, String(err));
    return err.problems;
  }
  return assert.fail('the board should be refused');
};

test('a short board gets its defaults', () => {
  const b = parseBoard(board({}, { dialogue: 'Hello.', move: 'push in' }), '/boards');
  assert.equal(b.models.hero.file, path.resolve('/boards', 'hero.glb'));
  const [shot] = b.shots;
  assert.deepEqual([b.look, b.size, shot.number, shot.seconds, shot.move.kind], ['sketch', [1280, 720], '1', 3, 'push_in']);
  assert.deepEqual([shot.camera.framing, shot.camera.on, shot.dialogue[0].style], ['full', ['hero'], 'speech']);
});

test('an inserted shot keeps the ids of the others and moves their numbers on', () => {
  const shots = ['a', 'b', 'c'].map((id) => ({ id, figures: ['hero'] }));
  const b = parseBoard(board({ shots: [shots[0], { id: 'new', figures: ['hero'] }, shots[1], { ...shots[2], number: '3A' }] }));
  assert.deepEqual(b.shots.map((s) => [s.id, s.number]), [['a', '1'], ['new', '2'], ['b', '3'], ['c', '3A']]);
});

test('every mistake is reported at once, with its place and the nearest names', () => {
  const found = problems({
    models: { hero: 'hero.glb' },
    shots: [
      { id: 'one', figures: ['hreo'], secnds: 4, camera: { framing: 'closeup', on: 'hero' } },
      { id: 'One', figures: ['hero'], camera: { from: [0, 1, 4], framing: 'wide' }, set: [{ shape: 'panel', size: [2, 2, 0.1], hole: { size: [3, 1] } }] },
      { figures: [] },
    ],
  }).join('\n');
  for (const want of [
    /names no model of this board: "hreo"\. Models: hero/, /unknown field "secnds"\. Known here: seconds/, /"framing" must be one of .*got "closeup"/,
    /id "One" is used twice \(upper and lower case/, /use either "from" and "at", or "framing"/, /must lie inside the panel, which is 2 wide and 2 high/,
    /shots\[2\]: "id" is missing/, /no figure to frame/,
  ]) assert.match(found, want);
  assert.match(problems([]).join('\n'), /expected an object/);
});

test('up: "z" takes places and turns as Blender has them', () => {
  const b = parseBoard(board({ up: 'z' }, { figures: [{ model: 'hero', at: [1, 2, 3] }], set: [{ shape: 'box', size: [1, 2, 3], at: [0, 5, 0], rotate: [0, 0, 90] }] }));
  assert.deepEqual(b.shots[0].figures[0].at, [1, 3, -2]);
  const [box] = b.shots[0].set;
  assert.deepEqual([box.size, box.at], [[1, 3, 2], [0, 0, -5]]);
  // A quarter turn round "up" is one round +Y here.
  box.spin.forEach((n, i) => assert.ok(Math.abs(n - [0, Math.SQRT1_2, 0, Math.SQRT1_2][i]) < 1e-9));
});

/** A 2 m tall, 0.6 m wide figure made of points, looking along `yaw`. */
function figure(x: number, z: number, yaw = 0) {
  const points = [];
  for (let y = 0; y <= 2; y += 0.1) for (const dx of [-0.3, 0, 0.3]) for (const dz of [-0.15, 0.15]) points.push([x + dx, y, z + dz]);
  return { points, head: { center: [x, 1.85, z], radius: 0.15 }, hips: [x, 1, z], height: 2, yaw };
}
const camera = (extra: object) => ({ framing: 'full', on: ['a'], roll: 0, offset: [0, 0, 0], zoom: 1, height: 'eye', ...extra });
const anchor = () => assert.fail('not used');

test('framings show what their names say, for any side, height and picture shape', () => {
  const a = figure(3, -2, 50);
  for (const aspect of [16 / 9, 0.6]) for (const side of [0, 90, 200]) for (const height of ['low', 'eye', 'high']) {
    const share: Record<string, number> = {};
    for (const framing of ['extreme_wide', 'wide', 'full', 'medium', 'close_up']) {
      const cam = placeCamera(camera({ framing, side, height }), { a }, aspect, anchor);
      const seen = a.points.map((p) => project(cam, p));
      const head = project(cam, a.head.center);
      assert.ok(head.depth > 0 && head.x > 0 && head.x < 1 && head.y > 0 && head.y < 1, `${framing} shows the head`);
      if (framing === 'full') assert.ok(seen.every((p) => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1), 'full shows everything');
      share[framing] = Math.max(...seen.map((p) => p.y)) - Math.min(...seen.map((p) => p.y));
    }
    assert.ok(share.extreme_wide < share.wide && share.wide < share.full && share.full < share.medium && share.medium < share.close_up, JSON.stringify(share));
  }
});

test('low cameras look up and stay above the ground; the side counts from the figure\'s own front', () => {
  const a = figure(0, 0, 90);
  const low = placeCamera(camera({ height: 'low', side: 0 }), { a }, 16 / 9, anchor, 0);
  assert.ok(low.from[1] >= 0.079 && low.from[1] < low.at[1]);
  // It looks along +X, so its front camera stands at +X and one on its left at -Z.
  assert.ok(low.from[0] > 1 && Math.abs(low.from[2]) < 0.5);
  assert.ok(placeCamera(camera({ side: 90 }), { a }, 16 / 9, anchor).from[2] < -1);
});

test('over the shoulder: the listener\'s head is near and to one side, the speaker is seen past it', () => {
  const figures = { a: figure(0, 0, 0), b: figure(0, 2, 180) };
  for (const side of [undefined, 90]) {
    const cam = placeCamera(camera({ framing: 'over_shoulder', over: 'a', on: ['b'], side }), figures, 16 / 9, anchor);
    const near = project(cam, figures.a.head.center);
    const far = project(cam, figures.b.head.center);
    assert.ok(near.depth > 0 && near.depth < far.depth);
    assert.ok(far.x > 0.25 && far.x < 0.75 && far.y > 0.1 && far.y < 0.7);
    assert.ok(Math.abs(near.x - far.x) > 0.15, `heads apart: ${near.x} ${far.x}`);
    assert.equal(near.x < far.x, side === undefined);
  }
});

test('a positive roll leans the camera clockwise', () => {
  const { up } = cameraAxes([0, 0, 5], [0, 0, 0], 20);
  assert.ok(up[0] > 0.3 && up[1] > 0.9);
});
