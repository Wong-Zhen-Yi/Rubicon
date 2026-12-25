import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMcpHandler } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import {
  batchEditPhotos,
  buildPhotoFilterChain,
  comparePhotoFiles,
  editPhotoFile,
  inspectPhotoFile,
} from '../src/photo-edit.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

test('buildPhotoFilterChain compiles ordered ffmpeg filters accurately', () => {
  const filters = buildPhotoFilterChain(
    {
      crop: { left: 0.1, top: 0.1, width: 0.8, height: 0.8, normalized: true },
      flipX: true,
      rotate: 90,
      resize: { width: 400, fit: 'inside' },
      exposure: 0.5,
      brightness: 10,
      contrast: 15,
      saturation: 20,
      temperature: 30,
      sharpen: 40,
      vignette: 25,
      preset: 'cinematic',
    },
    { displayWidth: 1000, displayHeight: 500, orientation: 1 },
  );
  assert.ok(filters.includes('crop=800:400:100:50'));
  assert.ok(filters.includes('hflip'));
  assert.ok(filters.includes('transpose=1'));
  assert.ok(filters.some((f) => f.startsWith('scale=400:-2')));
  assert.ok(filters.some((f) => f.startsWith('exposure=')));
  assert.ok(filters.some((f) => f.startsWith('eq=')));
  assert.ok(filters.some((f) => f.startsWith('colorbalance=')));
  assert.ok(filters.some((f) => f.startsWith('unsharp=')));
  assert.ok(filters.some((f) => f.startsWith('vignette=')));
});

test('local photo inspect, edit, non-overwrite safety, compare, batch, and MCP tools', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photo-edit-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const src = path.join(tmp, 'sample.png');
  makeImage(src, 320, 200, 'royalblue');

  const info = await inspectPhotoFile(src);
  assert.equal(info.displayWidth, 320);
  assert.equal(info.displayHeight, 200);

  // Refuses to overwrite the source image unless overwrite: true
  await assert.rejects(() => editPhotoFile({ inputPath: src, outputPath: src, brightness: 10 }), /already exists|Refusing/);

  // Crop + rotate 90 + preset + resize + inline preview
  const out = path.join(tmp, 'edited.jpg');
  const edited = await editPhotoFile({
    inputPath: src,
    outputPath: out,
    crop: { left: 20, top: 10, width: 200, height: 100 },
    rotate: 90,
    preset: 'vivid',
    contrast: 15,
    sharpen: 30,
    includePreview: true,
    previewMaxSize: 256,
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.format, 'jpeg');
  // 200x100 rotated 90 degrees -> 100x200
  assert.equal(edited.width, 100);
  assert.equal(edited.height, 200);
  assert.ok(edited.preview?.base64 && edited.preview.base64.length > 100);

  // Before/After comparison image
  const cmpPath = path.join(tmp, 'compare.jpg');
  const cmp = await comparePhotoFiles({ beforePath: src, afterPath: out, outputPath: cmpPath, height: 160, includePreview: true });
  assert.equal(cmp.ok, true);
  assert.equal(cmp.height, 160);
  assert.ok(cmp.width > 200);
  assert.ok(cmp.preview?.base64);

  // Batch editing
  const batchDir = path.join(tmp, 'batch');
  const batch = await batchEditPhotos({
    files: [src],
    outputDir: batchDir,
    recipe: { preset: 'bw', resize: { width: 160 }, format: 'webp' },
  });
  assert.equal(batch.ok, true);
  assert.equal(batch.succeeded.length, 1);
  assert.equal(batch.succeeded[0].width, 160);

  // MCP tools end-to-end
  const handle = createMcpHandler({} as unknown as ModelRenderSession);
  const mcpOut = path.join(tmp, 'mcp-edit.png');
  const mcpRes = await handle({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'photo_edit',
      arguments: {
        path: src,
        output_path: mcpOut,
        flip_x: true,
        preset: 'warm',
        vignette: 30,
        return_image: true,
      },
    },
  });
  const content = (mcpRes?.result as { content: any[]; isError?: boolean }).content;
  assert.equal((mcpRes?.result as any).isError, undefined);
  assert.equal(content.length, 2, 'text summary + inline image preview');
  assert.equal(content[1].type, 'image');
  assert.equal(fs.existsSync(mcpOut), true);
});
