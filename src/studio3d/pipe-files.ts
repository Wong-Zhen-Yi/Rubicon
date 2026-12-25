// The picture files a Bob-Pipe script names (texture=, rough_tex=, bump_tex=, hdri=), so a script can be moved to
// another folder or computer together with them. Only files the script itself names are ever touched.
import fs from 'node:fs';
import path from 'node:path';

/** Keywords whose value is a picture file, read relative to the working directory. */
const PICTURE_KEYS = ['texture', 'rough_tex', 'bump_tex', 'hdri'];

interface Token {
  kind: 'string' | 'word' | 'punct';
  text: string;
  start: number;
  end: number;
  line: number;
}

/** Splits a script into strings, words and single characters; comments and spaces are left out. */
function tokenize(pipe: string): Token[] {
  const out: Token[] = [];
  const word = /[A-Za-z_][A-Za-z0-9_]*/y;
  let line = 1;
  let i = 0;
  while (i < pipe.length) {
    const c = pipe[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '#') {
      while (i < pipe.length && pipe[i] !== '\n') i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i++;
      while (i < pipe.length && pipe[i] !== c && pipe[i] !== '\n') i++;
      out.push({ kind: 'string', text: pipe.slice(start + 1, i), start, end: Math.min(i + 1, pipe.length), line });
      i++;
      continue;
    }
    word.lastIndex = i;
    const m = word.exec(pipe);
    if (m) {
      out.push({ kind: 'word', text: m[0], start: i, end: i + m[0].length, line });
      i += m[0].length;
      continue;
    }
    if (!/\s/.test(c)) out.push({ kind: 'punct', text: c, start: i, end: i + 1, line });
    i++;
  }
  return out;
}

const isHdr = (name: string) => /\.hdr$/i.test(name.trim());

/**
 * Finds the strings that name picture files: the value of a picture keyword, the value of a variable used there, and
 * any other string ending in .hdr (a list of files, say). A name put together while the script runs can't be known here.
 */
function pictureTokens(pipe: string): Token[] {
  const tokens = tokenize(pipe);
  const found = new Set<Token>();
  const assignedTo = (name: string) => tokens.filter((t, i) => t.kind === 'string'
    && tokens[i - 1]?.text === '=' && tokens[i - 2]?.kind === 'word' && tokens[i - 2].text === name);
  tokens.forEach((t, i) => {
    if (t.kind === 'string' && isHdr(t.text)) {
      if (tokens[i - 1]?.text === '+' || tokens[i + 1]?.text === '+') {
        throw new Error(`Line ${t.line}: a picture name is put together with "+" ("${t.text}"). Write each file name out in full so it can be sent along.`);
      }
      found.add(t);
    }
    if (t.kind !== 'word' || !PICTURE_KEYS.includes(t.text) || tokens[i + 1]?.text !== '=' || tokens[i + 2]?.text === '=') return;
    const value = tokens[i + 2];
    const next = tokens[i + 3];
    const alone = !next || next.text === ',' || next.text === ')';
    if (value?.kind === 'string') {
      if (next?.text === '+') throw new Error(`Line ${t.line}: ${t.text}= is put together with "+" ("${value.text}"). Write the file name out in full so it can be sent along.`);
      if (value.text.trim()) found.add(value);
    } else if (value?.kind === 'word' && alone) {
      for (const s of assignedTo(value.text)) if (s.text.trim()) found.add(s);
    }
  });
  return [...found].sort((a, b) => a.start - b.start);
}

/** True when the script names at least one picture file. */
export function namesPictures(pipe: string): boolean {
  return pictureTokens(pipe).length > 0;
}

export interface PipeBundle {
  /** The script with each picture name replaced by the name of its copy. */
  pipe: string;
  /** Copies of the pictures, each under a plain, unique name. */
  files: string[];
  /** Copy name -> the name written in the script, to make messages readable again. */
  names: Record<string, string>;
}

/**
 * Copies the pictures a script names into `stageDir` and points the script at the copies, by bare file name.
 * Names are looked up from `cwd` (the script's folder), as Bob does. Throws if one is missing, before anything is sent.
 */
export function bundlePipeFiles(pipe: string, opts: { cwd?: string; stageDir: string }): PipeBundle {
  const baseDir = path.resolve(opts.cwd ?? process.cwd());
  const tokens = pictureTokens(pipe);
  const missing: string[] = [];
  const copies = new Map<string, string>();
  const names: Record<string, string> = {};
  for (const t of tokens) {
    const source = path.resolve(baseDir, t.text);
    if (copies.has(source)) continue;
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
      missing.push(`"${t.text}" (line ${t.line})`);
      continue;
    }
    const copy = `pic${copies.size + 1}-${path.basename(source).replace(/[^A-Za-z0-9._-]+/g, '_')}`;
    copies.set(source, copy);
    names[copy] = t.text;
  }
  if (missing.length) {
    throw new Error(`Picture file${missing.length > 1 ? 's' : ''} not found: ${missing.join(', ')}. Looked in ${baseDir}. Nothing was sent.`);
  }
  const files: string[] = [];
  for (const [source, copy] of copies) {
    const dest = path.join(opts.stageDir, copy);
    fs.copyFileSync(source, dest);
    files.push(dest);
  }
  let out = '';
  let at = 0;
  for (const t of tokens) {
    out += `${pipe.slice(at, t.start)}"${copies.get(path.resolve(baseDir, t.text))}"`;
    at = t.end;
  }
  return { pipe: out + pipe.slice(at), files, names };
}

/** Puts the script's own picture names back into a message from the worker. */
export function restorePictureNames(message: string, names: Record<string, string>): string {
  let out = message;
  for (const [copy, original] of Object.entries(names)) out = out.split(copy).join(original);
  return out;
}
