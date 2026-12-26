// Rubicon 3D Studio CLI — Blender-style scene editing + Bob-Pipe fast solid engine + Three.js / path-traced rendering.
// Run via `npm run studio3d -- <command> ...` or `node src/studio3d/cli.ts <command> ...`.
// Never touches Rubicon's private media library or port 8420.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from '../config.ts';
import { heavyTurn } from '../heavy-turn.ts';
import { LiveJobReporter, liveJobsDirFor, makeFileArtifact } from '../live-jobs.ts';
import { ModelRenderSession, type ViewSpec } from '../model-render.ts';
import {
  buildStudio3DScene,
  evalBobPipe,
  exportSceneToBlend,
  findBlenderBinary,
  findBobBinary,
} from './engine.ts';
import { buildParts, shortPartsResult } from './parts.ts';
import {
  applyStudio3DOp,
  compileSceneToPipe,
  createPresetScene,
  STUDIO3D_PRESETS,
  studio3dSpec,
  type Studio3DOp,
  type Studio3DPresetName,
  type Studio3DScene,
} from './scene.ts';

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function parseSize(raw: string | undefined): [number, number] | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d+)x(\d+)$/i);
  if (!m) throw new Error(`Invalid --size "${raw}". Expected WxH (e.g. 1024x768).`);
  return [Number(m[1]), Number(m[2])];
}

const BOOLEAN_FLAGS = new Set(['help', 'solid', 'stdin', 'contact-sheet', 'force', 'allow-open', 'full']);

export function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-h') {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function loadSceneFile(filePath: string): Studio3DScene {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, 'utf8');
  return JSON.parse(raw) as Studio3DScene;
}

function saveSceneFile(filePath: string, scene: Studio3DScene) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(scene, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, abs);
}

const USAGE = `Rubicon 3D Studio CLI (Blender-style scenes + Bob solid engine)

Usage:
  npm run studio3d -- spec
  npm run studio3d -- status
  npm run studio3d -- create <scene.r3d.json> [--name "My Model"] [--preset ${STUDIO3D_PRESETS.join('|')}]
  npm run studio3d -- inspect <scene.r3d.json|script.pipe> [--solid]
  npm run studio3d -- edit <scene.r3d.json> --op '<json>' | --ops '<json[]>' | --stdin
  npm run studio3d -- pipe <script.pipe|-> [--solid] [--out model.glb|stl|obj|blend] [--render out.png|gif] [--size WxH] [--spp N] [--frames N] [--fps F]
  npm run studio3d -- parts <folder> --out <dir> [--combined all.glb] [--prepend a.pipe,b.pipe] [--only name,other*] [--seconds 60] [--memory MB] [--workers N] [--force] [--allow-open] [--full]
  npm run studio3d -- build <scene.r3d.json> [--solid] [--out model.glb|stl|obj|pipe|blend] [--render out.png|gif] [--size WxH] [--spp N]
  npm run studio3d -- render <scene.r3d.json|script.pipe|model.glb> [--engine bob|three] [--views iso,front,right,top] [--contact-sheet] [--out out.png] [--size WxH] [--spp N]
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE);
    return;
  }

  if (cmd === 'spec') {
    console.log(studio3dSpec());
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify({
      bob: findBobBinary(),
      blender: findBlenderBinary(),
      presets: STUDIO3D_PRESETS,
    }, null, 2));
    return;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.help) {
    console.log(USAGE);
    return;
  }

  if ((positional.length && (cmd === 'render' || cmd === 'parts')) || typeof flags.render === 'string') {
    const [width, height] = parseSize(typeof flags.size === 'string' ? flags.size : undefined) ?? [];
    // The turn ends with this process.
    await heavyTurn(cmd === 'parts' ? 'studio3d_build_parts' : 'studio3d_render', {
      execution: 'local', engine: flags.engine, width, height, frames: Number(flags.frames) || undefined,
    }, { onWait: (reason) => console.error(reason) });
  }

  if (cmd === 'create') {
    const file = positional[0];
    if (!file) throw new Error('Missing output path: create <scene.r3d.json>');
    const presetRaw = typeof flags.preset === 'string' ? flags.preset : 'studio_pedestal';
    if (!STUDIO3D_PRESETS.includes(presetRaw as Studio3DPresetName)) {
      throw new Error(`Unknown preset "${presetRaw}". Choose from: ${STUDIO3D_PRESETS.join(', ')}`);
    }
    const name = typeof flags.name === 'string' ? flags.name : path.basename(file, path.extname(file)).replace(/\.r3d$/i, '');
    const scene = createPresetScene(presetRaw as Studio3DPresetName, name);
    saveSceneFile(file, scene);
    const { pipe } = compileSceneToPipe(scene);
    console.log(JSON.stringify({ ok: true, file: path.resolve(file), id: scene.id, name: scene.name, revision: scene.revision, objects: scene.objects.length, pipe }, null, 2));
    return;
  }

  if (cmd === 'edit') {
    const file = positional[0];
    if (!file) throw new Error('Missing scene path: edit <scene.r3d.json>');
    let scene = loadSceneFile(file);
    let ops: Studio3DOp[];
    if (flags.stdin) {
      const parsed = JSON.parse(await readStdin());
      ops = Array.isArray(parsed) ? parsed : [parsed];
    } else if (typeof flags.ops === 'string') {
      ops = JSON.parse(flags.ops);
      if (!Array.isArray(ops)) throw new Error('--ops must be a JSON array.');
    } else if (typeof flags.op === 'string') {
      ops = [JSON.parse(flags.op)];
    } else {
      throw new Error('Provide --op <json>, --ops <json[]>, or --stdin.');
    }
    for (const op of ops) {
      scene = applyStudio3DOp(scene, op);
    }
    saveSceneFile(file, scene);
    const evalRes = await buildStudio3DScene(scene, { solid: Boolean(flags.solid) });
    console.log(JSON.stringify({ ok: evalRes.ok, file: path.resolve(file), revision: scene.revision, objects: scene.objects.length, eval: evalRes }, null, 2));
    if (!evalRes.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'inspect') {
    const file = positional[0];
    if (!file) throw new Error('Missing file path: inspect <scene.r3d.json|script.pipe>');
    const abs = path.resolve(file);
    if (abs.endsWith('.pipe')) {
      const pipe = fs.readFileSync(abs, 'utf8');
      const res = await evalBobPipe({ pipe, solid: Boolean(flags.solid) });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const scene = loadSceneFile(abs);
    const res = await buildStudio3DScene(scene, { solid: Boolean(flags.solid) });
    console.log(JSON.stringify({ ok: res.ok, scene, eval: res }, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const liveReporter = process.env.RUBICON_LIVE_JOBS === '0'
    ? null
    : new LiveJobReporter({ dir: liveJobsDirFor(defaultDataDir()), source: 'cli' });

  if (cmd === 'pipe') {
    const src = positional[0] ?? '-';
    const pipe = src === '-' ? await readStdin() : fs.readFileSync(path.resolve(src), 'utf8');
    const out = typeof flags.out === 'string' ? path.resolve(flags.out) : undefined;
    const ext = out ? path.extname(out).toLowerCase() : '';
    const renderPath = typeof flags.render === 'string' ? path.resolve(flags.render) : undefined;
    const size = parseSize(typeof flags.size === 'string' ? flags.size : undefined);
    const spp = typeof flags.spp === 'string' ? Number(flags.spp) : undefined;
    const frames = typeof flags.frames === 'string' ? Number(flags.frames) : undefined;
    const fps = typeof flags.fps === 'string' ? Number(flags.fps) : undefined;

    const live = liveReporter?.startJob({
      kind: 'studio3d_pipe',
      label: `CLI Pipe: ${src === '-' ? (out ? path.basename(out) : 'stdin') : path.basename(src)}`,
      lane: renderPath ? 'local_heavy' : 'local_light',
      estimatedMemMb: renderPath ? 768 : 256,
    });
    const t0 = performance.now();
    try {
      if (out && ext === '.blend') {
        const tmpPipe = path.join(os.tmpdir(), `rubicon-cli-${Date.now()}.pipe`);
        fs.writeFileSync(tmpPipe, pipe, 'utf8');
        try {
          const check = await evalBobPipe({ pipe, solid: Boolean(flags.solid), renderPath, size, spp, frames, fps });
          if (!check.ok) {
            if (live) liveReporter?.finishJob(live.id, 'failed', { elapsedMs: performance.now() - t0, error: check.error });
            console.log(JSON.stringify(check, null, 2));
            process.exitCode = 1;
            return;
          }
          const blend = await exportSceneToBlend(tmpPipe, out);
          if (live) {
            const arts = [...check.written, ...(renderPath ? [renderPath] : [])].map((f) => makeFileArtifact(f)).filter((a): a is NonNullable<typeof a> => Boolean(a));
            liveReporter?.finishJob(live.id, 'done', { elapsedMs: performance.now() - t0, artifacts: arts });
          }
          console.log(JSON.stringify({ ...check, written: [...check.written, blend.path], blendEngine: blend.engine }, null, 2));
        } finally {
          fs.rmSync(tmpPipe, { force: true });
        }
        return;
      }

      const res = await evalBobPipe({
        pipe,
        solid: Boolean(flags.solid),
        outGlb: ext === '.glb' ? out : undefined,
        outStl: ext === '.stl' ? out : undefined,
        outObj: ext === '.obj' ? out : undefined,
        renderPath,
        size,
        spp,
        frames,
        fps,
      });
      if (live) {
        const arts = [...res.written, ...(renderPath ? [renderPath] : [])].map((f) => makeFileArtifact(f)).filter((a): a is NonNullable<typeof a> => Boolean(a));
        liveReporter?.finishJob(live.id, res.ok ? 'done' : 'failed', { elapsedMs: performance.now() - t0, error: res.error, artifacts: arts });
      }
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    } catch (err) {
      if (live) liveReporter?.finishJob(live.id, 'failed', { elapsedMs: performance.now() - t0, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  if (cmd === 'parts') {
    const folder = positional[0];
    if (!folder || typeof flags.out !== 'string') throw new Error('Usage: parts <folder of .pipe files> --out <dir>');
    const text = (key: string) => (typeof flags[key] === 'string' ? flags[key] as string : undefined);
    const list = (key: string) => text(key)?.split(',').map((s) => s.trim()).filter(Boolean);
    const num = (key: string) => {
      const raw = text(key);
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--${key} needs a number above 0.`);
      return n;
    };
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    const live = liveReporter?.startJob({
      kind: 'studio3d_build_parts',
      label: `CLI Parts: ${path.basename(path.resolve(folder))}`,
      lane: 'local_heavy',
      estimatedMemMb: 1024,
    });
    const t0 = performance.now();
    try {
      const res = await buildParts({
        folder,
        outDir: flags.out,
        cwd: process.cwd(),
        prepend: list('prepend'),
        only: list('only'),
        combined: text('combined'),
        seconds: num('seconds'),
        memoryMb: num('memory'),
        workers: num('workers'),
        force: Boolean(flags.force),
        solid: !flags['allow-open'],
        signal: stop.signal,
        onStart: (total) => {
          if (live) liveReporter?.updateJob(live.id, { progressDone: 0, progressTotal: total, progress: `Building 0/${total} parts` });
        },
        onProgress: (done, total, name, part) => {
          if (process.stderr.isTTY) process.stderr.write(`${done}/${total} ${name}\n`);
          if (live && part) {
            liveReporter?.addPart(live.id, {
              name: part.name,
              status: part.status,
              triangles: part.triangles,
              closed: part.closed,
              ms: part.ms,
              error: part.error,
              file: part.file,
            }, done, total);
          }
        },
      });
      if (live) {
        if (res.combined?.file) liveReporter?.addArtifact(live.id, res.combined.file);
        liveReporter?.finishJob(live.id, res.ok ? 'done' : 'failed', {
          elapsedMs: performance.now() - t0,
          summary: `${res.built} built, ${res.unchanged} unchanged, ${res.failed} failed`,
        });
      }
      console.log(JSON.stringify(flags.full ? res : shortPartsResult(res), null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    } catch (err) {
      if (live) liveReporter?.finishJob(live.id, stop.signal.aborted ? 'cancelled' : 'failed', { elapsedMs: performance.now() - t0, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  if (cmd === 'build' || cmd === 'export') {
    const file = positional[0];
    if (!file) throw new Error(`Missing scene path: ${cmd} <scene.r3d.json>`);
    const scene = loadSceneFile(file);
    const out = typeof flags.out === 'string' ? path.resolve(flags.out) : undefined;
    const ext = out ? path.extname(out).toLowerCase() : '';
    const renderPath = typeof flags.render === 'string' ? path.resolve(flags.render) : undefined;
    const size = parseSize(typeof flags.size === 'string' ? flags.size : undefined);
    const spp = typeof flags.spp === 'string' ? Number(flags.spp) : undefined;

    if (out && ext === '.pipe') {
      const { pipe } = compileSceneToPipe(scene);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, pipe, 'utf8');
      console.log(JSON.stringify({ ok: true, written: [out], pipe }, null, 2));
      return;
    }

    if (out && ext === '.blend') {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-blend-'));
      try {
        const { pipe } = compileSceneToPipe(scene);
        const tmpPipe = path.join(tmpDir, 'scene.pipe');
        const tmpGlb = path.join(tmpDir, 'scene.glb');
        fs.writeFileSync(tmpPipe, pipe, 'utf8');
        const res = await buildStudio3DScene(scene, { solid: Boolean(flags.solid), outGlb: tmpGlb, renderPath, size, spp });
        if (!res.ok) {
          console.log(JSON.stringify(res, null, 2));
          process.exitCode = 1;
          return;
        }
        const src = res.engine === 'bob' ? tmpPipe : tmpGlb;
        const blend = await exportSceneToBlend(src, out, { noGround: !scene.world.ground });
        console.log(JSON.stringify({ ...res, written: [...res.written.filter((w) => w !== tmpGlb), blend.path], blendEngine: blend.engine }, null, 2));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
      return;
    }

    const res = await buildStudio3DScene(scene, {
      solid: Boolean(flags.solid),
      outGlb: ext === '.glb' ? out : undefined,
      outStl: ext === '.stl' ? out : undefined,
      outObj: ext === '.obj' ? out : undefined,
      renderPath,
      size,
      spp,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'render') {
    const file = positional[0];
    if (!file) throw new Error('Missing file path: render <scene.r3d.json|script.pipe|model.glb>');
    const abs = path.resolve(file);
    const engine = typeof flags.engine === 'string' ? flags.engine : (abs.endsWith('.r3d.json') || abs.endsWith('.pipe') ? 'bob' : 'three');
    const out = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(os.tmpdir(), `rubicon-3d-${Date.now()}.png`);
    const size = parseSize(typeof flags.size === 'string' ? flags.size : undefined);
    const spp = typeof flags.spp === 'string' ? Number(flags.spp) : undefined;

    if (engine === 'bob' && (abs.endsWith('.r3d.json') || abs.endsWith('.pipe'))) {
      const pipe = abs.endsWith('.pipe') ? fs.readFileSync(abs, 'utf8') : compileSceneToPipe(loadSceneFile(abs)).pipe;
      const res = await evalBobPipe({ pipe, renderPath: out, size: size ?? [1024, 768], spp: spp ?? 24 });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    // Three.js multi-view / contact-sheet studio renderer
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-3d-three-'));
    const session = new ModelRenderSession();
    try {
      let modelFile = abs;
      if (abs.endsWith('.r3d.json')) {
        modelFile = path.join(tmpDir, 'scene.glb');
        const built = await buildStudio3DScene(loadSceneFile(abs), { outGlb: modelFile });
        if (!built.ok) throw new Error(built.error || 'Failed to build GLB.');
      } else if (abs.endsWith('.pipe')) {
        modelFile = path.join(tmpDir, 'scene.glb');
        const built = await evalBobPipe({ pipe: fs.readFileSync(abs, 'utf8'), outGlb: modelFile });
        if (!built.ok) throw new Error(built.error || 'Failed to build GLB.');
      }
      const views: ViewSpec[] = typeof flags.views === 'string'
        ? flags.views.split(',').map((s) => s.trim()).filter(Boolean)
        : ['iso'];
      const rendered = await session.render({
        file: modelFile,
        views,
        contactSheet: Boolean(flags['contact-sheet']) || views.length > 1,
        width: size?.[0] ?? 1024,
        height: size?.[1] ?? 1024,
        outputPath: out,
      });
      console.log(JSON.stringify({ ok: true, engine: 'three', ...rendered }, null, 2));
    } finally {
      await session.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
