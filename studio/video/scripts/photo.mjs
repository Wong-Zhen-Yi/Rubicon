import { parseArgs } from 'node:util';
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { withEditor } from './lib/editor.mjs';

const screen = process.argv[2] === 'screenshot';
const help = screen
  ? `npm run screenshot -- --source desktop|editor|timeline [--output file.png]
  --time 1.5   Timeline position in seconds (default 0)
  --delay 3    Wait 0–10 seconds before screen capture`
  : `npm run photo -- --id MEDIA_ID [--output edited.png]
  --crop left,top,width,height   Upright source pixels
  --rotate 90|180|270            Clockwise degrees
  --flip-x --flip-y              Mirror before rotation
  --brightness -100…100 --contrast -100…100 --saturation -100…100
  --width PIXELS                 Preserve aspect ratio
  --format png|jpeg|webp         Defaults to the output extension or PNG
Use --brightness=-10 for negative values.`;

async function main() {
  const str = { type: 'string' },
    flag = { type: 'boolean' };
  const { values: v } = parseArgs({
    args: process.argv.slice(3),
    options: {
      help: { type: 'boolean', short: 'h' },
      output: str,
      ...(screen
        ? { source: str, time: str, delay: str }
        : {
            id: str,
            crop: str,
            rotate: str,
            'flip-x': flag,
            'flip-y': flag,
            brightness: str,
            contrast: str,
            saturation: str,
            width: str,
            format: str,
          }),
    },
  });
  if (v.help) return console.log(help);
  if (screen ? !v.source : !v.id) throw Error(help);
  const ext = path
    .extname(v.output ?? '')
    .slice(1)
    .toLowerCase();
  const format = screen ? 'png' : (v.format ?? (ext === 'jpg' ? 'jpeg' : ext || 'png'));
  if (v.output !== undefined && (!ext || (ext === 'jpg' ? 'jpeg' : ext) !== format))
    throw Error('Output extension must match the image format.');
  if (v.output) {
    const existing = await lstat(v.output).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (existing) throw Error('EEXIST: choose a new output file.');
  }
  const number = (key) => (v[key] === undefined ? undefined : Number(v[key]));
  const coords = v.crop?.split(',');
  if (coords && (coords.length !== 4 || coords.some((n) => !n.trim()))) throw Error(help);
  const [left, top, width, height] = coords?.map(Number) ?? [];
  await withEditor(
    (call) =>
      screen
        ? call('take_screenshot', {
            source: v.source,
            time: number('time'),
            delay: number('delay'),
          })
        : call('edit_photo', {
            mediaId: v.id,
            crop: coords ? { left, top, width, height } : undefined,
            rotate: number('rotate'),
            flipX: v['flip-x'],
            flipY: v['flip-y'],
            brightness: number('brightness'),
            contrast: number('contrast'),
            saturation: number('saturation'),
            width: number('width'),
            format,
          }),
    v.output
  );
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
