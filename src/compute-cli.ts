// Rubicon Compute Link CLI — discover Tailscale & Computer Link peers and offload 3D, Photo, or shell jobs.
// Run via `npm run compute -- <command> ...` or `node src/compute-cli.ts <command> ...`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyWorkload,
  discoverPeers,
  findComputerLinkBinary,
  findTailscaleBinary,
  offloadBobPipe,
  offloadViaComputerLink,
  type ExecutionTarget,
  type RouteVia,
} from './compute-link.ts';
import { compileSceneToPipe, type Studio3DScene } from './studio3d/scene.ts';

const USAGE = `Rubicon Compute Link & Tailscale Offload CLI

Usage:
  npm run compute -- status
  npm run compute -- discover [--no-probe] [--port 8420]
  npm run compute -- route <studio3d_build|studio3d_render|photo_edit|photo_batch|video_export|command> [--width N] [--height N] [--spp N] [--frames N] [--files N] [--has-peer]
  npm run compute -- offload-3d <device> <scene.r3d.json|script.pipe> [--out out.png|gif|glb|stl|obj] [--size 1024x768] [--spp 24] [--solid] [--via auto|tailscale|lan] [--timeout SECONDS]
  npm run compute -- run <device> --cmd "<command>" [--in file1,file2] [--get out1,out2] [--out-dir ./out] [--via auto|tailscale|lan] [--kind compute] [--timeout SECONDS] [--local-fallback]

Jobs go through the Computer Link compute pool ("cl pool"): they use the worker's shared locks and
memory guard, show in "cl pool jobs", and are ended at the time limit. <device> is a pool worker
name from "cl pool status" (for example room-pc); Windows and Unix workers both work.
`;

const BOOLEAN_FLAGS = new Set(['help', 'no-probe', 'has-peer', 'solid', 'local-fallback']);

/** `--timeout` in seconds, as milliseconds. */
function timeoutFlag(value: string | boolean | undefined): number | undefined {
  const secs = typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : undefined;
}

export function parseFlags(argv: string[]) {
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
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-h') flags.help = true;
    else positional.push(a);
  }
  return { positional, flags };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE);
    return;
  }
  const { positional, flags } = parseFlags(rest);
  if (flags.help) {
    console.log(USAGE);
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify({
      computerLink: findComputerLinkBinary(),
      tailscale: findTailscaleBinary(),
    }, null, 2));
    return;
  }

  if (cmd === 'discover') {
    const res = await discoverPeers({
      probeRubicon: !flags['no-probe'],
      rubiconPort: typeof flags.port === 'string' ? Number(flags.port) : 8420,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'route') {
    const kind = positional[0] as 'studio3d_build' | 'studio3d_render' | 'photo_edit' | 'photo_batch' | 'video_export' | 'command' | undefined;
    if (!kind) throw new Error('Usage: route <studio3d_build|studio3d_render|photo_edit|photo_batch|video_export|command> [--width N] [--height N] [--spp N] [--frames N] [--files N] [--has-peer]');
    const pref: ExecutionTarget = flags.preference === 'local' || flags.preference === 'offload' ? flags.preference : 'auto';
    const decision = classifyWorkload({
      kind,
      width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
      height: typeof flags.height === 'string' ? Number(flags.height) : undefined,
      spp: typeof flags.spp === 'string' ? Number(flags.spp) : undefined,
      frames: typeof flags.frames === 'string' ? Number(flags.frames) : undefined,
      fileCount: typeof flags.files === 'string' ? Number(flags.files) : undefined,
      hasOffloadPeer: Boolean(flags['has-peer']),
      preference: pref,
    });
    console.log(JSON.stringify(decision, null, 2));
    return;
  }

  if (cmd === 'offload-3d') {
    const [device, file] = positional;
    if (!device || !file) throw new Error('Usage: offload-3d <device> <scene.r3d.json|script.pipe> [--out out.png]');
    const abs = path.resolve(file);
    const pipe = abs.endsWith('.pipe')
      ? fs.readFileSync(abs, 'utf8')
      : compileSceneToPipe(JSON.parse(fs.readFileSync(abs, 'utf8')) as Studio3DScene).pipe;
    const outPath = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(os.tmpdir(), `rubicon-offload-${Date.now()}.png`);
    const ext = path.extname(outPath).slice(1).toLowerCase() || 'png';
    const isRender = ext === 'png' || ext === 'gif';
    const rawSize = typeof flags.size === 'string' ? flags.size.trim() : '1024x768';
    const sizeMatch = rawSize.match(/^(\d+)x(\d+)$/i);
    if (!sizeMatch) throw new Error(`Invalid --size "${rawSize}". Expected WxH (e.g. 1024x768).`);
    const size = `${sizeMatch[1]}x${sizeMatch[2]}`;
    const rawSpp = typeof flags.spp === 'string' ? Number(flags.spp) : 24;
    const spp = Number.isFinite(rawSpp) ? Math.max(1, Math.min(512, Math.round(rawSpp))) : 24;
    const via = (flags.via === 'tailscale' || flags.via === 'lan') ? (flags.via as RouteVia) : 'auto';
    const [width, height] = size.split('x').map(Number);
    const res = await offloadBobPipe({
      device,
      via,
      pipe,
      cwd: path.dirname(abs),
      outPath,
      width,
      height,
      spp,
      solid: Boolean(flags.solid),
      timeoutMs: timeoutFlag(flags.timeout),
      onLog: (line) => console.error(line),
    });
    console.log(JSON.stringify({ ok: true, device, via, ranOn: res.ranOn, runId: res.runId, fallbackReason: res.fallbackReason, written: res.outputs, stdout: res.stdout.trim() }, null, 2));
    return;
  }

  if (cmd === 'run') {
    const device = positional[0];
    const remoteCommand = typeof flags.cmd === 'string' ? flags.cmd : positional.slice(1).join(' ');
    if (!device || !remoteCommand) throw new Error('Usage: run <device> --cmd "<command>" [--in f1,f2] [--get o1,o2] [--out-dir dir]');
    const via = (flags.via === 'tailscale' || flags.via === 'lan') ? (flags.via as RouteVia) : 'auto';
    const localInputFiles = typeof flags.in === 'string' ? flags.in.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const expectedOutputNames = typeof flags.get === 'string' ? flags.get.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const localOutputDir = typeof flags['out-dir'] === 'string' ? path.resolve(flags['out-dir']) : process.cwd();
    const res = await offloadViaComputerLink({
      device,
      via,
      localInputFiles,
      remoteCommand,
      expectedOutputNames,
      localOutputDir,
      kind: typeof flags.kind === 'string' ? flags.kind : undefined,
      timeoutMs: timeoutFlag(flags.timeout),
      localFallback: Boolean(flags['local-fallback']),
      onLog: (line) => console.error(line),
    });
    console.log(JSON.stringify({ ok: true, device, via, ranOn: res.target, runId: res.runId, outputs: res.outputs, stdout: res.stdout.trim(), stderr: res.stderr.trim() }, null, 2));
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
