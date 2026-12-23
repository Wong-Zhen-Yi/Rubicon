// Choosing an encoder, with made-up probe results: none of this needs the hardware, or ffmpeg.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HwAccel } from '../src/config.ts';
import { encoderFor, encoderOrder, EncoderRegistry, meets, SOFTWARE, type EncoderNeeds } from '../src/encoders.ts';
import { buildTranscodeArgs, type TranscodeRequest } from '../src/ffmpeg.ts';

const HARDWARE = ['nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox'] as const;

/** A registry on a computer where only these encoders run. `probed` lists the tests it made. */
function computerWith(...working: HwAccel[]) {
  const probed: HwAccel[] = [];
  const registry = new EncoderRegistry(async (adapter) => {
    probed.push(adapter.id);
    return working.includes(adapter.id);
  });
  const pick = async (needs: Partial<EncoderNeeds>, ...preferred: HwAccel[]) =>
    (await registry.pick({ codec: 'h264', ...needs }, preferred)).id;
  return { registry, probed, pick };
}

for (const id of HARDWARE) {
  test(`${id} converts video when it runs here, and the processor does when it doesn't`, async () => {
    assert.equal(await computerWith(id).pick({}, id), id);
    assert.equal(await computerWith().pick({}, id), 'none');
  });

  test(`${id} gives way to any other graphics encoder that runs, then to the processor`, async () => {
    assert.equal(await computerWith(...HARDWARE).pick({}, ...encoderOrder(id)), id, 'the chosen one comes first');
    for (const other of HARDWARE.filter((x) => x !== id)) {
      assert.equal(await computerWith(other).pick({}, ...encoderOrder(id)), other);
    }
    assert.equal(await computerWith().pick({}, ...encoderOrder(id)), 'none');
    assert.equal(await computerWith(...HARDWARE).pick({ width: 7680, height: 4320 }, ...encoderOrder(id)), 'none');
  });

  test(`${id} is only given what it can do`, async () => {
    const pc = computerWith(id);
    const everythingToday = { width: 3840, height: 2160, tenBit: true, hdrTonemap: true, burnSubtitles: true, upscale: true };
    assert.equal(await pc.pick(everythingToday, id), id);
    assert.equal(await pc.pick({ codec: 'vp8' }, id), 'none', 'WebM video');
    assert.equal(await pc.pick({ width: 7680, height: 4320 }, id), 'none', '8K');
    assert.equal(await pc.pick({ hdrTonemap: true }, id), id, 'HDR tone mapping runs on the processor before encoding');
    const { can } = encoderFor(id);
    assert.equal(await pc.pick({ width: can.maxWidth, height: can.maxHeight }, id), id, 'its largest picture');
    assert.equal(await pc.pick({ width: can.maxWidth + 2, height: 2 }, id), 'none', 'too wide');
    assert.equal(await pc.pick({ width: 2, height: can.maxHeight + 2 }, id), 'none', 'too tall');
    assert.equal(await pc.pick({ width: null, height: null }, id), id, 'a size nobody knows');
  });
}

test('with no graphics encoder at all, everything is converted by the processor', async () => {
  const pc = computerWith();
  for (const needs of [{}, { codec: 'vp8' }, { width: 7680, height: 4320 }, { tenBit: true, burnSubtitles: true, upscale: true }] as const) {
    assert.equal(await pc.pick(needs, ...HARDWARE), 'none');
    assert.ok(meets(SOFTWARE.can, { codec: 'h264', ...needs }));
  }
});

test('the first preferred encoder that runs and can do the job wins', async () => {
  const pc = computerWith('qsv', 'vaapi');
  assert.equal(await pc.pick({}, 'nvenc', 'vaapi', 'qsv'), 'vaapi');
  assert.equal(await computerWith(...HARDWARE).pick({}, ...encoderOrder('none')), 'none', 'choosing the processor means the processor');
  assert.equal(await pc.pick({}), 'none');
});

test('each graphics encoder is tested once, and only when it could be used', async () => {
  const pc = computerWith('nvenc');
  await pc.pick({ codec: 'vp8' }, 'nvenc');
  await pc.pick({}, 'none');
  assert.deepEqual(pc.probed, []);
  await Promise.all([pc.pick({}, 'nvenc'), pc.pick({}, 'nvenc'), pc.pick({ tenBit: true }, 'nvenc')]);
  await pc.pick({}, 'nvenc');
  assert.deepEqual(pc.probed, ['nvenc']);
  pc.registry.reset();
  await pc.pick({}, 'nvenc');
  assert.deepEqual(pc.probed, ['nvenc', 'nvenc']);
});

test('a test that cannot even start counts as not available', async () => {
  const registry = new EncoderRegistry(async () => { throw new Error('spawn ffmpeg ENOENT'); });
  assert.equal((await registry.pick({ codec: 'h264' }, ['nvenc'])).id, 'none');
});

test('every encoder keeps the ffmpeg options it has always had', () => {
  const req: TranscodeRequest = {
    input: 'in.mkv', format: 'hls', hlsDir: 'out', start: 0, videoStream: 0, audioStream: 1, burnSubtitle: null,
    copyVideo: false, copyAudio: true, maxHeight: 1080, videoKbps: 4000, hevcTag: false,
  };
  const options = (hwAccel: HwAccel, extra: Partial<TranscodeRequest> = {}) => {
    const args = buildTranscodeArgs({ ...req, ...extra }, { hwAccel, vaapiDevice: '/dev/dri/renderD128' } as never);
    const from = args.indexOf('-c:v');
    return args.slice(from + 1, args.indexOf('-c:a')).join(' ');
  };
  const rate = '-profile:v high -b:v 4000k -maxrate 6000k -bufsize 8000k';
  const keys = '-force_key_frames expr:gte(t,n_forced*4)';
  assert.equal(options('nvenc'), `h264_nvenc -preset p4 ${rate} ${keys} -forced-idr 1`);
  assert.equal(options('qsv'), `h264_qsv -preset veryfast ${rate} ${keys}`);
  assert.equal(options('vaapi'), `h264_vaapi ${rate} ${keys}`);
  assert.equal(options('amf'), `h264_amf -quality speed ${rate} ${keys}`);
  assert.equal(options('videotoolbox'), `h264_videotoolbox -realtime 1 ${rate} ${keys}`);
  assert.equal(options('none'), `libx264 -preset veryfast -profile:v high -level:v 4.2 -crf 22 -maxrate 4000k -bufsize 8000k ${keys} -sc_threshold 0`);
  assert.equal(options('nvenc', { format: 'webm' }), 'libvpx -deadline realtime -cpu-used 5 -b:v 4000k -g 48', 'WebM never uses the graphics card');
  assert.equal(options('nvenc', { copyVideo: true }), 'copy');

  const vaapi = buildTranscodeArgs(req, { hwAccel: 'vaapi', vaapiDevice: '/dev/dri/renderD128' } as never).join(' ');
  assert.match(vaapi, /-vaapi_device \/dev\/dri\/renderD128 -i in\.mkv .*,format=yuv420p,format=nv12,hwupload\[v\]/);
});

test('upscaled encodes tune NVENC spatial-aq and libx264 CRF to preserve detail', () => {
  const req: TranscodeRequest = {
    input: 'in.mkv', format: 'hls', hlsDir: 'out', start: 0, videoStream: 0, audioStream: 1, burnSubtitle: null,
    copyVideo: false, copyAudio: true, maxHeight: 1080, videoKbps: 9200, hevcTag: false,
    upscaleTo: { width: 1920, height: 1080 },
  };
  const options = (hwAccel: HwAccel) => {
    const args = buildTranscodeArgs(req, { hwAccel, vaapiDevice: '/dev/dri/renderD128' } as never);
    const from = args.indexOf('-c:v');
    return args.slice(from + 1, args.indexOf('-c:a')).join(' ');
  };
  const nvenc = options('nvenc');
  assert.match(nvenc, /-spatial-aq 1 -aq-strength 8/);
  assert.match(nvenc, /-color_primaries bt709 -color_trc bt709 -colorspace bt709/);

  const cpu = options('none');
  assert.match(cpu, /-crf 20\b/);
  assert.doesNotMatch(cpu, /-crf 22\b/);
  assert.match(cpu, /-color_primaries bt709 -color_trc bt709 -colorspace bt709/);

  const qsv = options('qsv');
  assert.doesNotMatch(qsv, /-spatial-aq/);

  const vt = options('videotoolbox');
  assert.match(vt, /-realtime 1/);
  assert.match(vt, /-spatial_aq 1/);
  assert.match(vt, /-color_primaries bt709 -color_trc bt709 -colorspace bt709/);
});

test('encoderOrder prioritizes VideoToolbox on macOS and NVENC elsewhere', () => {
  assert.deepEqual(encoderOrder('nvenc', 'darwin').slice(0, 2), ['nvenc', 'videotoolbox']);
  assert.deepEqual(encoderOrder('videotoolbox', 'darwin')[0], 'videotoolbox');
  assert.deepEqual(encoderOrder('amf', 'linux').slice(0, 2), ['amf', 'nvenc']);
  assert.deepEqual(encoderOrder('none', 'darwin'), ['none']);
});
