// Joints and clips for .glb files from the command line: `npm run rig -- model.glb rig.json --out moving.glb`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rigGlbFile, type RigSpec } from './glb-rig.ts';

const USAGE = `Rubicon rig: give a .glb a skeleton and moving clips, or edit the clips it has.

Usage:
  npm run rig -- <model.glb>                              List its joints, parts and clips
  npm run rig -- <model.glb> <rig.json|-> --out <new.glb> Apply a rig file ("-" reads it from standard input)

The rig file:
  {
    "up": "z",                                      positions as in the Bob script ("y": as in the .glb, the default)
    "joints": [ { "name": "shoulder", "position": [0, 0, 0.05] },
                { "name": "elbow", "parent": "shoulder", "position": [0, 0, 0.5] } ],
    "bind": [ { "parts": "upper", "bone": "elbow" },                          rigid
              { "parts": "sleeve", "bones": ["shoulder", "elbow"], "blend": 0.1 }, flexible
              { "parts": "*", "bone": "shoulder" } ],
    "clips": [ { "name": "wave", "ease": "smooth",
                 "tracks": { "elbow": { "rotation": [[0, 0,0,0], [0.5, 0,60,0], [1, 0,0,0]] } } } ],
    "remove_clips": [], "read_clips": [], "replace_rig": false
  }
Every field is optional; docs/agent-3d-tools.md explains them.
`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const rest: string[] = [];
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') return void console.log(USAGE);
    if (argv[i] === '--out') {
      out = argv[++i];
      if (!out) throw new Error('--out needs a file name.');
    } else if (argv[i].startsWith('--')) throw new Error(`Unknown option ${argv[i]}. Run with --help for usage.`);
    else rest.push(argv[i]);
  }
  if (!rest.length) return void console.log(USAGE);
  if (rest.length > 2) throw new Error('Give one model and one rig file.');
  let spec: RigSpec = {};
  if (rest[1]) {
    const text = fs.readFileSync(rest[1] === '-' ? 0 : path.resolve(rest[1]), 'utf8');
    try {
      spec = JSON.parse(text) as RigSpec;
    } catch (err) {
      throw new Error(`The rig file is not valid JSON: ${err instanceof Error ? err.message : err}`);
    }
  }
  console.log(JSON.stringify(await rigGlbFile(rest[0], spec, out), null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
