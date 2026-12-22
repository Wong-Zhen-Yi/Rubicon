// English titles and saved view choices. Synthetic data only: a scratch database with made-up titles and a
// fake local llama-server, so no model or network is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { now, openDb } from '../src/db.ts';
import { Locks } from '../src/lock.ts';
import { startServer } from '../src/main.ts';
import {
  cleanReply,
  DEFAULT_LOCAL_MODEL,
  DEFAULT_LOCAL_MODEL_URL,
  isLocalModelUrl,
  listLocalModels,
  needsTranslation,
  resolveLocalModelEndpoint,
  TitleTranslator,
  type TranslateSettings,
} from '../src/translate.ts';

function scratchDb(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-translate-'));
  const db = openDb(path.join(dir, 'library.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Movies', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const add = (title: string, sort: string, filePath = `/fake/${sort}.mkv`, libraryId = lib) => db.prepare(
    `INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, 'movie', ?, 1, 1, ?, ?, ?)`,
  ).run(libraryId, filePath, title, sort, now());
  add('Zulu Test', 'zulu test');
  add('東京テスト物語', '東京テスト物語');
  add('Тестовый Фильм', 'тестовый фильм');
  return { db, lib, dir };
}

/** A stand-in for local llama-server `/v1/chat/completions` that answers from a table and records requests. */
function fakeLlamaServer(
  answers: Record<string, string>,
  asked: string[] = [],
  opts: { onRequest?: (url: string, init?: RequestInit, body?: any) => void } = {},
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0);
    assert.equal('keep_alive' in body, false, 'must not send Ollama-specific keep_alive');
    assert.equal('think' in body, false, 'must not send Ollama-specific think');
    opts.onRequest?.(String(url), init, body);
    const title = body.messages.at(-1).content;
    asked.push(title);
    return new Response(JSON.stringify({ choices: [{ message: { content: `"${answers[title] ?? title}"\n` } }] }), { status: 200 });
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

test('the local model server address has to be this computer', () => {
  assert.equal(isLocalModelUrl('http://127.0.0.1:18434/v1'), true);
  assert.equal(isLocalModelUrl('http://localhost:8080/v1'), true);
  assert.equal(isLocalModelUrl('http://[::1]:18434/v1'), true);
  assert.equal(isLocalModelUrl('http://192.168.1.20:18434/v1'), false);
  assert.equal(isLocalModelUrl('https://example.com'), false);
  assert.equal(isLocalModelUrl('file:///etc/passwd'), false);
  assert.equal(isLocalModelUrl('not a url'), false);
});

test('model replies are cut down to one plain title', () => {
  assert.equal(cleanReply('"Tokyo Test Story"\n'), 'Tokyo Test Story');
  assert.equal(cleanReply('English title: Test Film\nNote: literal'), 'Test Film');
  assert.equal(cleanReply('<think>hmm</think>\n「Test」'), 'Test');
  assert.equal(cleanReply('   \n'), null);
  assert.equal(cleanReply('x'.repeat(400)), null);
});

test('resolveLocalModelEndpoint enforces loopback, normalizes /v1, and reads live Hermes server.json', (t) => {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-hermes-'));
  t.after(() => fs.rmSync(hermesHome, { recursive: true, force: true }));

  assert.throws(() => resolveLocalModelEndpoint('http://example.com/v1', { hermesHome: null }), /this computer/);
  assert.deepEqual(resolveLocalModelEndpoint('http://127.0.0.1:8080', { hermesHome: null }), {
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: '',
  });
  assert.deepEqual(resolveLocalModelEndpoint('', { hermesHome: null }), {
    baseUrl: DEFAULT_LOCAL_MODEL_URL,
    apiKey: '',
  });

  const stateDir = path.join(hermesHome, 'runtimes', 'llamacpp');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, 'server.json');

  // Live managed Hermes llama-server state with bearer key.
  fs.writeFileSync(stateFile, JSON.stringify({
    base_url: 'http://127.0.0.1:18434/v1',
    pid: process.pid,
    api_key: 'hermes-local-key',
  }));
  assert.deepEqual(resolveLocalModelEndpoint('', { hermesHome }), {
    baseUrl: 'http://127.0.0.1:18434/v1',
    apiKey: 'hermes-local-key',
  });
  assert.deepEqual(resolveLocalModelEndpoint('http://127.0.0.1:18434', { hermesHome }), {
    baseUrl: 'http://127.0.0.1:18434/v1',
    apiKey: 'hermes-local-key',
  });
  assert.deepEqual(resolveLocalModelEndpoint('http://127.0.0.1:8080', { hermesHome }), {
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: '',
  });

  // Dead PID state is ignored.
  fs.writeFileSync(stateFile, JSON.stringify({
    base_url: 'http://127.0.0.1:19999/v1',
    pid: 99999999,
    api_key: 'stale-key',
  }));
  assert.deepEqual(resolveLocalModelEndpoint(DEFAULT_LOCAL_MODEL_URL, { hermesHome }), {
    baseUrl: DEFAULT_LOCAL_MODEL_URL,
    apiKey: '',
  });

  // Non-loopback server.json is rejected.
  fs.writeFileSync(stateFile, JSON.stringify({
    base_url: 'http://192.168.1.9:18434/v1',
    pid: process.pid,
    api_key: 'bad-key',
  }));
  assert.deepEqual(resolveLocalModelEndpoint(DEFAULT_LOCAL_MODEL_URL, { hermesHome }), {
    baseUrl: DEFAULT_LOCAL_MODEL_URL,
    apiKey: '',
  });
});

test('titles are translated once via llama-server /v1/chat/completions, saved, and shown in English only when turned on', async (t) => {
  const { db, lib } = scratchDb(t);
  const settings: TranslateSettings = {
    translateTitles: true,
    ollamaUrl: DEFAULT_LOCAL_MODEL_URL,
    translateModel: DEFAULT_LOCAL_MODEL,
  };
  const asked: string[] = [];
  const endpoints: string[] = [];
  const tr = new TitleTranslator(
    db,
    () => settings,
    fakeLlamaServer(
      { '東京テスト物語': 'Tokyo Test Story', 'Тестовый Фильм': 'A Test Film' },
      asked,
      { onRequest: (url) => endpoints.push(url) },
    ),
    undefined,
    { hermesHome: null },
  );

  assert.deepEqual(tr.pendingTitles().sort(), ['Тестовый Фильм', '東京テスト物語'].sort());
  tr.schedule();
  await settle(tr);
  assert.equal(asked.length, 2, 'Latin titles are never sent');
  assert.equal(endpoints[0], `${DEFAULT_LOCAL_MODEL_URL}/chat/completions`);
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

test('TitleTranslator uses Hermes server.json bearer auth and auto-picks model when translateModel is empty', async (t) => {
  const { db } = scratchDb(t);
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-hermes-auth-'));
  t.after(() => fs.rmSync(hermesHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(hermesHome, 'runtimes', 'llamacpp'), { recursive: true });
  fs.writeFileSync(path.join(hermesHome, 'runtimes', 'llamacpp', 'server.json'), JSON.stringify({
    base_url: 'http://127.0.0.1:18434/v1',
    pid: process.pid,
    api_key: 'secret-hermes-token',
  }));

  const seenAuth: string[] = [];
  const seenModels: string[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const headers = init?.headers as Record<string, string> | undefined;
    seenAuth.push(headers?.Authorization ?? '');
    if (u.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'gemma-4-E4B-it-Q4_K_M' }] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    seenModels.push(body.model);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Translated' } }] }), { status: 200 });
  }) as typeof fetch;

  const tr = new TitleTranslator(
    db,
    () => ({ translateTitles: true, ollamaUrl: DEFAULT_LOCAL_MODEL_URL, translateModel: '' }),
    fakeFetch,
    undefined,
    { hermesHome },
  );
  tr.schedule();
  await settle(tr);
  assert.equal(tr.status.error, null);
  assert.ok(seenAuth.every((a) => a === 'Bearer secret-hermes-token'));
  assert.deepEqual(seenModels, ['gemma-4-E4B-it-Q4_K_M', 'gemma-4-E4B-it-Q4_K_M']);
});

test('a missing llama-server stops the run with a plain reason and nothing is saved', async (t) => {
  const { db } = scratchDb(t);
  const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  const tr = new TitleTranslator(
    db,
    () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:1/v1', translateModel: DEFAULT_LOCAL_MODEL }),
    down,
    undefined,
    { hermesHome: null },
  );
  tr.schedule();
  await settle(tr);
  assert.match(tr.status.error ?? '', /llama-server isn’t answering/);
  assert.doesNotMatch(tr.status.error ?? '', /ollama/i);
  assert.equal(tr.currentStatus().translated, 0);
  assert.equal(tr.currentStatus().pending, 2);

  const missingModel = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  const tr2 = new TitleTranslator(
    db,
    () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:1/v1', translateModel: 'gemma-missing' }),
    missingModel,
    undefined,
    { hermesHome: null },
  );
  tr2.schedule();
  await settle(tr2);
  assert.match(tr2.status.error ?? '', /llama-server doesn’t have the model “gemma-missing”/);
  assert.doesNotMatch(tr2.status.error ?? '', /ollama/i);
});

test('nothing is translated while the setting is off', async (t) => {
  const { db } = scratchDb(t);
  const asked: string[] = [];
  const tr = new TitleTranslator(
    db,
    () => ({ translateTitles: false, ollamaUrl: DEFAULT_LOCAL_MODEL_URL, translateModel: DEFAULT_LOCAL_MODEL }),
    fakeLlamaServer({}, asked),
    undefined,
    { hermesHome: null },
  );
  tr.schedule();
  await settle(tr);
  assert.equal(asked.length, 0);
});

test('titles in locked folders and locked libraries are never sent to the local model or counted as pending', async (t) => {
  const { db, lib } = scratchDb(t);
  const locks = new Locks(db, { platform: 'linux' });

  // Add a second library (locked as a whole) and a shows library with locked/unlocked series.
  const lockedLib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Private', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const showsLib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Shows', 'shows', '[]', ?)").run(now()).lastInsertRowid);

  // Move one movie into a locked folder, add a movie in a locked library.
  db.prepare("UPDATE items SET path = '/media/Secret/tokyo.mkv' WHERE title = '東京テスト物語'").run();
  db.prepare(
    `INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, 'movie', ?, 1, 1, ?, ?, ?)`,
  ).run(lockedLib, '/media/PrivateLib/film.mkv', '秘密の映画', '秘密の映画', now());

  // Series 1: locked by folder.
  db.prepare(
    `INSERT INTO series (library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(showsLib, '秘密のドラマ', '秘密のドラマ', '/media/Shows/LockedShow', now());
  // Series 2: unlocked folder, should be translated.
  db.prepare(
    `INSERT INTO series (library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(showsLib, '公開ドラマ', '公開ドラマ', '/media/Shows/OpenShow', now());
  // Series 3: null folder, only locked episode -> must be excluded.
  const nullLockedSeriesId = Number(db.prepare(
    `INSERT INTO series (library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, NULL, ?)`,
  ).run(showsLib, 'フォルダなし秘密', 'フォルダなし秘密', now()).lastInsertRowid);
  db.prepare(
    `INSERT INTO items (library_id, series_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, ?, 'episode', ?, 1, 1, ?, ?, ?)`,
  ).run(showsLib, nullLockedSeriesId, '/media/Secret/ep1.mkv', '秘密エピソード1', '秘密エピソード1', now());
  // Series 4: null folder, has an unlocked episode -> should be translated.
  const nullOpenSeriesId = Number(db.prepare(
    `INSERT INTO series (library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, NULL, ?)`,
  ).run(showsLib, 'フォルダなし公開', 'フォルダなし公開', now()).lastInsertRowid);
  db.prepare(
    `INSERT INTO items (library_id, series_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, ?, 'episode', ?, 1, 1, ?, ?, ?)`,
  ).run(showsLib, nullOpenSeriesId, '/media/Open/ep1.mkv', 'Open Ep 1', 'open ep 1', now());
  // Series 5: in locked library -> must be excluded.
  db.prepare(
    `INSERT INTO series (library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(lockedLib, '鍵付きライブラリ番組', '鍵付きライブラリ番組', '/media/PrivateLib/Show', now());

  await locks.add('/media/Secret', '123456');
  await locks.add('/media/Shows/LockedShow', '123456');
  await locks.addLibrary(lockedLib, '654321');

  // Even if a device unlocks the folder, background model translation must STILL never see locked titles!
  const { token } = await locks.unlock('123456', 'local', undefined);
  assert.ok(token);

  const asked: string[] = [];
  const tr = new TitleTranslator(
    db,
    () => ({ translateTitles: true, ollamaUrl: DEFAULT_LOCAL_MODEL_URL, translateModel: DEFAULT_LOCAL_MODEL }),
    fakeLlamaServer({
      'Тестовый Фильм': 'Test Film',
      '公開ドラマ': 'Open Drama',
      'フォルダなし公開': 'Folderless Open',
    }, asked),
    locks,
    { hermesHome: null },
  );

  const pending = tr.pendingTitles().sort();
  assert.deepEqual(pending, ['Тестовый Фильм', 'フォルダなし公開', '公開ドラマ'].sort());
  assert.equal(tr.currentStatus().pending, 3);

  tr.schedule();
  await settle(tr);
  assert.deepEqual(asked.sort(), ['Тестовый Фильм', 'フォルダなし公開', '公開ドラマ'].sort());
  for (const forbidden of ['東京テスト物語', '秘密の映画', '秘密のドラマ', 'フォルダなし秘密', '秘密エピソード1', '鍵付きライブラリ番組']) {
    assert.equal(asked.includes(forbidden), false, `locked title "${forbidden}" must never be sent to model`);
  }
  assert.equal(tr.currentStatus().pending, 0);
  assert.equal(tr.currentStatus().translated, 3);
  assert.equal(lib > 0, true);
});

test('listLocalModels queries /v1/models with bearer auth, falls back to /props, and merges Hermes GGUF files', async (t) => {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-hermes-models-'));
  t.after(() => fs.rmSync(hermesHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(hermesHome, 'runtimes', 'llamacpp'), { recursive: true });
  fs.mkdirSync(path.join(hermesHome, 'models', 'nested-dir'), { recursive: true });
  fs.writeFileSync(path.join(hermesHome, 'models', 'gemma-4-E4B-it-Q4_K_M.gguf'), 'fake');
  fs.writeFileSync(path.join(hermesHome, 'models', 'Qwen3.5-9B-Q4_K_M.gguf'), 'fake');
  fs.writeFileSync(path.join(hermesHome, 'models', 'mmproj-gemma-f16.gguf'), 'fake');
  fs.writeFileSync(path.join(hermesHome, 'models', 'readme.txt'), 'ignore');
  fs.writeFileSync(path.join(hermesHome, 'models', 'nested-dir', 'ignored.gguf'), 'fake');
  fs.writeFileSync(path.join(hermesHome, 'runtimes', 'llamacpp', 'server.json'), JSON.stringify({
    base_url: 'http://127.0.0.1:18434/v1',
    pid: process.pid,
    api_key: 'k-test',
  }));

  const seen: { url: string; auth: string }[] = [];
  const models = await listLocalModels(DEFAULT_LOCAL_MODEL_URL, (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    seen.push({ url: String(url), auth: headers?.Authorization ?? '' });
    if (String(url) === 'http://127.0.0.1:18434/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'gemma-4-E4B-it-Q4_K_M' }, { id: 'custom-loaded' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch, { hermesHome });

  assert.deepEqual(seen, [{ url: 'http://127.0.0.1:18434/v1/models', auth: 'Bearer k-test' }]);
  assert.deepEqual(models, ['gemma-4-E4B-it-Q4_K_M', 'custom-loaded', 'Qwen3.5-9B-Q4_K_M']);

  // Fallback probing via /props -> /v1/models on port 8080 when 18434 is unreachable.
  const probed = await listLocalModels(DEFAULT_LOCAL_MODEL_URL, (async (url: string | URL | Request) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:8080/props') return new Response('{}', { status: 200 });
    if (u === 'http://127.0.0.1:8080/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'local-8080-model' }] }), { status: 200 });
    }
    throw new TypeError('connection refused');
  }) as typeof fetch, { hermesHome: null, discoverDiskModels: false });
  assert.deepEqual(probed, ['local-8080-model']);

  // Remote URLs are always rejected.
  assert.deepEqual(await listLocalModels('http://example.com/v1', undefined, { hermesHome }), []);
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
