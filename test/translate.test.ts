// English titles and saved view choices. Synthetic data only: a scratch database with made-up titles and a
// fake Ollama, so no model or network is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { now, openDb } from '../src/db.ts';
import { startServer } from '../src/main.ts';
import { cleanReply, isLocalOllama, listLocalModels, needsTranslation, TitleTranslator, type TranslateSettings } from '../src/translate.ts';

function scratchDb(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-translate-'));
  const db = openDb(path.join(dir, 'library.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Movies', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const add = (title: string, sort: string) => db.prepare(
    `INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, 'movie', ?, 1, 1, ?, ?, ?)`,
  ).run(lib, `/fake/${sort}.mkv`, title, sort, now());
  add('Zulu Test', 'zulu test');
  add('東京テスト物語', '東京テスト物語');
  add('Тестовый Фильм', 'тестовый фильм');
  return { db, lib };
}

/** A stand-in for Ollama's /api/chat that answers from a table and records what it was asked. */
function fakeOllama(answers: Record<string, string>, asked: string[] = []): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, false);
    assert.equal(body.think, false);
    assert.equal(body.keep_alive, '15s');
    const title = body.messages.at(-1).content;
    asked.push(title);
    return new Response(JSON.stringify({ message: { content: `"${answers[title] ?? title}"\n` } }), { status: 200 });
  }) as typeof fetch;
}

async function settle(tr: TitleTranslator) {
  while (tr.status.running) await new Promise((r) => setTimeout(r, 5));
}

test('only titles with letters outside the Latin script need translating', () => {
  assert.equal(needsTranslation('Test Movie'), false);
  assert.equal(needsTranslation('Café Société 2'), false);
  assert.equal(needsTranslation('東京テスト物語'), true);
  assert.equal(needsTranslation('Тестовый Фильм'), true);
  assert.equal(needsTranslation('테스트 2'), true);
  assert.equal(needsTranslation('2001'), false);
});

test('the Ollama address has to be this computer', () => {
  assert.equal(isLocalOllama('http://127.0.0.1:11434'), true);
  assert.equal(isLocalOllama('http://localhost:11434'), true);
  assert.equal(isLocalOllama('http://[::1]:11434'), true);
  assert.equal(isLocalOllama('http://192.168.1.20:11434'), false);
  assert.equal(isLocalOllama('https://example.com'), false);
  assert.equal(isLocalOllama('file:///etc/passwd'), false);
  assert.equal(isLocalOllama('not a url'), false);
});

test('model replies are cut down to one plain title', () => {
  assert.equal(cleanReply('"Tokyo Test Story"\n'), 'Tokyo Test Story');
  assert.equal(cleanReply('English title: Test Film\nNote: literal'), 'Test Film');
  assert.equal(cleanReply('<think>hmm</think>\n「Test」'), 'Test');
  assert.equal(cleanReply('   \n'), null);
  assert.equal(cleanReply('x'.repeat(400)), null);
});

test('titles are translated once, saved, and shown in English only when turned on', async (t) => {
  const { db, lib } = scratchDb(t);
  const settings: TranslateSettings = { translateTitles: true, ollamaUrl: 'http://127.0.0.1:11434', translateModel: 'test-model' };
  const asked: string[] = [];
  const tr = new TitleTranslator(db, () => settings, fakeOllama({ '東京テスト物語': 'Tokyo Test Story', 'Тестовый Фильм': 'A Test Film' }, asked));

  assert.deepEqual(tr.pendingTitles().sort(), ['Тестовый Фильм', '東京テスト物語'].sort());
  tr.schedule();
  await settle(tr);
  assert.equal(asked.length, 2, 'Latin titles are never sent');
  assert.deepEqual(tr.currentStatus(), { ...tr.status, pending: 0, translated: 2 });

  // A second pass, such as after a rescan, sends nothing already translated.
  tr.schedule();
  await settle(tr);
  assert.equal(asked.length, 2);

  const catalog = new Catalog(db);
  const titles = () => catalog.browseLibrary(1, lib)!.items!.map((i) => [i.title, i.originalTitle]);
  assert.deepEqual(titles().map(([title]) => title).sort(), ['Zulu Test', 'Тестовый Фильм', '東京テスト物語'].sort());
  assert.ok(titles().every(([, original]) => original === null));
  assert.equal(catalog.search(1, 'Tokyo').movies.length, 0, 'English titles are not searched while hidden');

  catalog.englishTitles = true;
  // Title order follows the English titles: A Test Film, Tokyo Test Story, Zulu Test.
  assert.deepEqual(titles(), [['A Test Film', 'Тестовый Фильм'], ['Tokyo Test Story', '東京テスト物語'], ['Zulu Test', null]]);
  assert.deepEqual(catalog.search(1, 'Tokyo').movies.map((m) => m.title), ['Tokyo Test Story']);
  assert.deepEqual(catalog.search(1, '東京').movies.map((m) => m.title), ['Tokyo Test Story']);
});

test('a missing Ollama stops the run with a plain reason and nothing is saved', async (t) => {
  const { db } = scratchDb(t);
  const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  const tr = new TitleTranslator(db, () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:1', translateModel: 'm' }), down);
  tr.schedule();
  await settle(tr);
  assert.match(tr.status.error ?? '', /Ollama isn’t answering/);
  assert.equal(tr.currentStatus().translated, 0);
  assert.equal(tr.currentStatus().pending, 2);

  const missingModel = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  const tr2 = new TitleTranslator(db, () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:1', translateModel: 'qwen-test' }), missingModel);
  tr2.schedule();
  await settle(tr2);
  assert.match(tr2.status.error ?? '', /ollama pull qwen-test/);
});

test('nothing is translated while the setting is off', async (t) => {
  const { db } = scratchDb(t);
  const asked: string[] = [];
  const tr = new TitleTranslator(db, () => ({ translateTitles: false, ollamaUrl: 'http://127.0.0.1:11434', translateModel: 'm' }), fakeOllama({}, asked));
  tr.schedule();
  await settle(tr);
  assert.equal(asked.length, 0);
});

test('view choices are kept on the server, and only known ones', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-prefs-'));
  const app = await startServer({ dataDir: path.join(dir, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.port}`;
  const put = (key: string, value: unknown) => fetch(`${base}/api/prefs/${key}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: JSON.stringify({ value }),
  });
  assert.equal((await put('sort.3', { sort: 'random', seed: 42 })).status, 200);
  assert.equal((await put('libraryView', 'grid')).status, 200);
  assert.equal((await put('somethingElse', 1)).status, 400);
  assert.equal((await put('libraryView', 'x'.repeat(600))).status, 400);
  const got = await (await fetch(`${base}/api/prefs`, { headers: { 'X-Requested-With': 'test' } })).json();
  assert.deepEqual(got, { 'sort.3': { sort: 'random', seed: 42 }, libraryView: 'grid' });

  const bad = await fetch(`${base}/api/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: JSON.stringify({ ollamaUrl: 'http://example.com' }),
  });
  assert.equal(bad.status, 400, 'titles never go to another computer');
});

test('a catalog opened on a database set up by older code adds the tables it needs', (t) => {
  // A headless server started before an update keeps the old db.ts in memory and loads this catalog on demand.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-old-schema-'));
  const db = openDb(path.join(dir, 'library.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec('DROP TABLE IF EXISTS translations; DROP TABLE IF EXISTS prefs;');
  const lib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Movies', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const catalog = new Catalog(db);
  assert.deepEqual(catalog.browseLibrary(1, lib)!.items, []);
  assert.deepEqual(catalog.getHome(1).continueWatching, []);
  assert.deepEqual(catalog.prefs(), {});
});

test('local OpenAI-compatible /v1 endpoints and model discovery work', async (t) => {
  const { db } = scratchDb(t);
  const endpoints: string[] = [];
  const fakeOpenAi = (async (url: string | URL | Request, init?: RequestInit) => {
    endpoints.push(String(url));
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, false);
    const title = body.messages.at(-1).content;
    return new Response(JSON.stringify({ choices: [{ message: { content: `EN:${title}` } }] }), { status: 200 });
  }) as typeof fetch;
  const tr = new TitleTranslator(db, () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:11434/v1', translateModel: 'qwen3:4b' }), fakeOpenAi);
  tr.schedule();
  await settle(tr);
  assert.equal(tr.status.error, null);
  assert.equal(endpoints[0], 'http://127.0.0.1:11434/v1/chat/completions');

  const models = await listLocalModels('http://127.0.0.1:11434/v1', (async (url: string | URL | Request) => {
    if (String(url).endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen3:4b' }, { id: 'llama3.2:latest' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch);
  assert.deepEqual(models, ['qwen3:4b', 'llama3.2:latest']);
  assert.deepEqual(await listLocalModels('http://example.com/v1'), []);
});
