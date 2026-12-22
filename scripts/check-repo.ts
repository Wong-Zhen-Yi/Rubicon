// Zero-dependency repository health check:
//   1. No circular static runtime imports in src/**/*.ts or web/**/*.js
//   2. Canonical SKILL.md and packaged agent-harness SKILL.md are byte-for-byte identical
//   3. Bundled shaders/*.glsl files exist and contain a valid //!HOOK header
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: node scripts/check-repo.ts\nRun static cycle, SKILL.md parity, and GLSL shader header checks.');
  process.exit(0);
}

function collectFiles(dir: string, ext: string, ignoreDirs: Set<string> = new Set()): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      out.push(...collectFiles(full, ext, ignoreDirs));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out.sort();
}

/** Strip JS/TS comments while preserving string literals (single, double, template). */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < n) {
          out += source[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isTypeOnlyNamedImport(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return true;
  const parts = inner.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
}

function extractRelativeImports(filePath: string, isTs: boolean): string[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const code = stripComments(raw);
  const edges: string[] = [];

  // Match `import ... from '...'` and `export ... from '...'`
  const fromRe = /(^|[;\n])\s*(import|export)\s+(?!\()([\s\S]*?)\s+from\s+(['"])(\.\.?\/[^'"]+)\4/g;
  for (const match of code.matchAll(fromRe)) {
    const clause = match[3].trim();
    const spec = match[5];
    if (isTs && (/^type\s+/.test(clause) || isTypeOnlyNamedImport(clause))) continue;
    edges.push(spec);
  }

  // Match bare side-effect imports `import '...'`
  const bareRe = /(^|[;\n])\s*import\s+(['"])(\.\.?\/[^'"]+)\2/g;
  for (const match of code.matchAll(bareRe)) {
    edges.push(match[3]);
  }

  const resolved: string[] = [];
  const dir = path.dirname(filePath);
  for (const spec of edges) {
    const candidate = path.resolve(dir, spec);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      resolved.push(candidate);
    }
  }
  return [...new Set(resolved)];
}

function findCycles(files: string[], isTs: boolean): string[][] {
  const graph = new Map<string, string[]>();
  const allowed = new Set(files);
  for (const file of files) {
    graph.set(file, extractRelativeImports(file, isTs).filter((target) => allowed.has(target)));
  }

  const state = new Map<string, number>(); // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  const dfs = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        const rawCycle = [...stack.slice(idx), next].map((p) => path.relative(ROOT, p));
        // Canonicalize cycle rotation for deduplication.
        const ring = rawCycle.slice(0, -1);
        const minNode = [...ring].sort()[0];
        const minIdx = ring.indexOf(minNode);
        const key = [...ring.slice(minIdx), ...ring.slice(0, minIdx)].join(' -> ');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push(rawCycle);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) dfs(file);
  }
  return cycles;
}

let failures = 0;

// 1. Static runtime import cycle checks
const srcFiles = collectFiles(path.join(ROOT, 'src'), '.ts');
const webFiles = collectFiles(path.join(ROOT, 'web'), '.js', new Set(['vendor']));
const srcCycles = findCycles(srcFiles, true);
const webCycles = findCycles(webFiles, false);

if (srcCycles.length === 0) {
  console.log(`OK   src/ import graph (${srcFiles.length} files, 0 cycles)`);
} else {
  failures++;
  console.error(`FAIL src/ circular runtime imports (${srcCycles.length}):`);
  for (const cycle of srcCycles) console.error(`  - ${cycle.join(' -> ')}`);
}

if (webCycles.length === 0) {
  console.log(`OK   web/ import graph (${webFiles.length} files, 0 cycles)`);
} else {
  failures++;
  console.error(`FAIL web/ circular runtime imports (${webCycles.length}):`);
  for (const cycle of webCycles) console.error(`  - ${cycle.join(' -> ')}`);
}

// 2. SKILL.md byte-for-byte parity check
const skillA = path.join(ROOT, 'skills', 'cli-anything-rubicon', 'SKILL.md');
const skillB = path.join(ROOT, 'agent-harness', 'cli_anything', 'rubicon', 'skills', 'SKILL.md');
if (!fs.existsSync(skillA) || !fs.existsSync(skillB)) {
  failures++;
  console.error('FAIL SKILL.md parity: one or both SKILL.md files are missing.');
} else {
  const bufA = fs.readFileSync(skillA);
  const bufB = fs.readFileSync(skillB);
  if (Buffer.compare(bufA, bufB) === 0) {
    console.log('OK   SKILL.md parity (skills/ and agent-harness/ match byte-for-byte)');
  } else {
    failures++;
    console.error('FAIL SKILL.md parity: skills/cli-anything-rubicon/SKILL.md differs from agent-harness/cli_anything/rubicon/skills/SKILL.md');
  }
}

// 3. Shaders validation
const shadersDir = path.join(ROOT, 'shaders');
const shaderFiles = collectFiles(shadersDir, '.glsl');
if (shaderFiles.length === 0) {
  failures++;
  console.error('FAIL shaders/: no *.glsl files found.');
} else {
  const badShaders: string[] = [];
  for (const file of shaderFiles) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/^\/\/!HOOK\s+\S+/m.test(text)) {
      badShaders.push(path.relative(ROOT, file));
    }
  }
  if (badShaders.length === 0) {
    console.log(`OK   shaders/ (${shaderFiles.length} GLSL files with valid //!HOOK headers)`);
  } else {
    failures++;
    console.error(`FAIL shaders/: missing valid //!HOOK header in: ${badShaders.join(', ')}`);
  }
}

process.exit(failures === 0 ? 0 : 1);
