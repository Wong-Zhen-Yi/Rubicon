import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ensureCatalogTables } from './catalog.ts';
import { now } from './db.ts';
import type { Locks } from './lock.ts';
import { sortTitle } from './parse.ts';

// English titles for videos named in other scripts. Each title is translated once by a local llama.cpp
// (`llama-server`) OpenAI-compatible model server on this computer (matching Hermes Agent's local runtime),
// then kept in library.db keyed by the original text, so rescans, renamed folders and duplicate titles never
// translate the same text twice. Nothing goes to an online service (see isLocalModelUrl), and titles from
// locked folders or locked libraries are never sent to any model.

export const DEFAULT_LOCAL_MODEL_URL = 'http://127.0.0.1:18434/v1';
export const DEFAULT_LOCAL_MODEL = 'gemma-4-E4B-it-Q4_K_M';

export type TranslateLocks = Pick<Locks, 'isLocked' | 'unscoped'>;

export interface TranslateSettings {
  translateTitles: boolean;
  /** Base URL of the local llama-server endpoint (kept as `ollamaUrl` in config.json for compatibility). */
  ollamaUrl: string;
  translateModel: string;
}

export interface TranslateStatus {
  running: boolean;
  /** Titles finished in the current or last run. */
  done: number;
  /** Titles the current or last run set out to translate. */
  total: number;
  /** Titles still waiting for an English version. */
  pending: number;
  translated: number;
  error: string | null;
  finishedAt: number | null;
}

export interface LocalModelEndpoint {
  baseUrl: string;
  apiKey: string;
}

export interface LocalModelDiscoveryOptions {
  /** Override Hermes home directory (`null` disables reading `~/.hermes`). */
  hermesHome?: string | null;
  /** Whether to merge local `.gguf` files from `${hermesHome}/models/`. Defaults to true. */
  discoverDiskModels?: boolean;
}

/** Letters outside the Latin script, such as Japanese, Chinese, Korean, Cyrillic, Greek, Arabic or Thai. */
const FOREIGN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

/** Titles written in Latin letters are left alone: most are English already, and a model would "fix" them. */
export function needsTranslation(title: string): boolean {
  return FOREIGN_LETTER.test(title);
}

/** The local model server address must be on this computer, so titles never leave it. */
export function isLocalModelUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

function normalizeV1BaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function defaultHermesHome(override?: string | null): string | null {
  if (override === null) return null;
  if (typeof override === 'string') return override;
  return process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHermesServerState(hermesHome: string): LocalModelEndpoint | null {
  const statePath = path.join(hermesHome, 'runtimes', 'llamacpp', 'server.json');
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(raw) as { base_url?: unknown; pid?: unknown; api_key?: unknown };
    if (typeof state.base_url !== 'string' || !isLocalModelUrl(state.base_url)) return null;
    if (!isPidAlive(state.pid)) return null;
    return {
      baseUrl: normalizeV1BaseUrl(state.base_url),
      apiKey: typeof state.api_key === 'string' ? state.api_key : '',
    };
  } catch {
    return null;
  }
}

function discoverHermesDiskModels(hermesHome: string): string[] {
  const modelsDir = path.join(hermesHome, 'models');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(modelsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const models: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.gguf') || lower.startsWith('mmproj-')) continue;
    const id = entry.name.slice(0, -5);
    if (id) models.push(id);
  }
  return models.sort();
}

/**
 * Resolves the local llama-server OpenAI-compatible `/v1` endpoint and optional Bearer API key.
 * Always enforces loopback-only addresses and checks Hermes's managed `server.json` state file.
 */
export function resolveLocalModelEndpoint(
  configuredUrl: string,
  opts: { hermesHome?: string | null; fetchImpl?: typeof fetch } = {},
): LocalModelEndpoint {
  const trimmed = configuredUrl.trim();
  if (trimmed && !isLocalModelUrl(trimmed)) {
    throw new Error('The local model server address must be on this computer (localhost or 127.0.0.1).');
  }
  const target = trimmed ? normalizeV1BaseUrl(trimmed) : DEFAULT_LOCAL_MODEL_URL;
  const hermesHome = defaultHermesHome(opts.hermesHome);
  const managed = hermesHome ? readHermesServerState(hermesHome) : null;
  const isDefault = !trimmed || target === DEFAULT_LOCAL_MODEL_URL || target === 'http://localhost:18434/v1';
  if (managed) {
    if (isDefault) return managed;
    try {
      if (new URL(managed.baseUrl).origin === new URL(target).origin) {
        return { baseUrl: target, apiKey: managed.apiKey };
      }
    } catch {}
  }
  return { baseUrl: target, apiKey: '' };
}

async function fetchV1Models(v1Url: string, apiKey: string, fetchImpl: typeof fetch): Promise<string[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchImpl(`${v1Url}/models`, { headers, signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.json() as { data?: { id?: string }[] };
    return (Array.isArray(body.data) ? body.data.map((m) => m?.id) : [])
      .filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeLlamaServerModels(rootUrl: string, apiKey: string, fetchImpl: typeof fetch): Promise<string[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const props = await fetchImpl(`${rootUrl}/props`, { headers, signal: controller.signal });
    if (!props.ok) return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return fetchV1Models(`${rootUrl}/v1`, apiKey, fetchImpl);
}

/**
 * Discover models available on a local llama-server (`/v1/models` with `/props` fallback probing on
 * standard Hermes/llama.cpp ports) and local `.gguf` files under `${HERMES_HOME}/models/`.
 */
export async function listLocalModels(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  opts: LocalModelDiscoveryOptions = {},
): Promise<string[]> {
  if (baseUrl.trim() && !isLocalModelUrl(baseUrl)) return [];
  let endpoint: LocalModelEndpoint;
  try {
    endpoint = resolveLocalModelEndpoint(baseUrl, { hermesHome: opts.hermesHome });
  } catch {
    return [];
  }

  let serverModels = await fetchV1Models(endpoint.baseUrl, endpoint.apiKey, fetchImpl);
  const isDefault = !baseUrl.trim() || endpoint.baseUrl === DEFAULT_LOCAL_MODEL_URL || endpoint.baseUrl === 'http://localhost:18434/v1';
  if (serverModels === null && isDefault) {
    for (const root of ['http://127.0.0.1:18434', 'http://127.0.0.1:8080']) {
      const probed = await probeLlamaServerModels(root, endpoint.apiKey, fetchImpl);
      if (probed !== null) {
        serverModels = probed;
        break;
      }
    }
  }

  const hermesHome = defaultHermesHome(opts.hermesHome);
  const diskModels = opts.discoverDiskModels !== false && hermesHome
    ? discoverHermesDiskModels(hermesHome)
    : [];

  return [...new Set([...(serverModels ?? []), ...diskModels])];
}

const PROMPT = 'Translate the video title the user sends into natural English. Translate the meaning into English words; '
  + 'do not romanize it. Keep numbers, episode and season markers, and names of people. Do not guess the names of other works. '
  + 'Reply with only the English title on one line, with no quotes or notes.';

/** The model's reply cut down to one plain line, or null when there's nothing usable. */
export function cleanReply(reply: string): string | null {
  const line = reply
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const text = line.replace(/^(english( title)?|translation)\s*:\s*/i, '').replace(/^["'“”‘’「『]+|["'“”‘’」』]+$/g, '').trim();
  if (!text || text.length > 300) return null;
  return text;
}

export class TitleTranslator {
  private db: DatabaseSync;
  private settings: () => TranslateSettings;
  private fetchImpl: typeof fetch;
  private locks?: TranslateLocks;
  private hermesHome?: string | null;
  private stopped = false;
  private again = false;
  private abort: AbortController | null = null;
  status: TranslateStatus = { running: false, done: 0, total: 0, pending: 0, translated: 0, error: null, finishedAt: null };

  constructor(
    db: DatabaseSync,
    settings: () => TranslateSettings,
    fetchImpl: typeof fetch = fetch,
    locks?: TranslateLocks,
    opts?: { hermesHome?: string | null },
  ) {
    this.db = db;
    this.settings = settings;
    this.fetchImpl = fetchImpl;
    this.locks = locks;
    this.hermesHome = opts?.hermesHome;
    ensureCatalogTables(db);
  }

  /** Library titles that still need an English version, excluding locked folders and locked libraries. */
  pendingTitles(): string[] {
    const titles = new Set<string>();
    const itemRows = this.db.prepare(`
      SELECT title, path, library_id FROM items WHERE title NOT IN (SELECT source FROM translations)
    `).all() as { title: string; path: string; library_id: number }[];
    for (const row of itemRows) {
      if (!needsTranslation(row.title)) continue;
      if (this.locks?.isLocked(row.path, row.library_id)) continue;
      titles.add(row.title);
    }

    const seriesRows = this.db.prepare(`
      SELECT id, title, folder, library_id FROM series WHERE title NOT IN (SELECT source FROM translations)
    `).all() as { id: number; title: string; folder: string | null; library_id: number }[];
    const candidateSeries = seriesRows.filter((s) => needsTranslation(s.title));
    if (!this.locks) {
      for (const s of candidateSeries) titles.add(s.title);
      return [...titles];
    }
    // Fetch episode paths for candidate series in a single batched query instead of N+1 queries.
    const epsBySeries = new Map<number, { path: string; library_id: number }[]>();
    const needEpCheck = candidateSeries.filter((s) => !this.locks!.isLocked(s.folder ?? '', s.library_id));
    if (needEpCheck.length) {
      for (let i = 0; i < needEpCheck.length; i += 500) {
        const chunk = needEpCheck.slice(i, i + 500);
        const marks = chunk.map(() => '?').join(', ');
        const epRows = this.db
          .prepare(`SELECT series_id, path, library_id FROM items WHERE series_id IN (${marks})`)
          .all(...chunk.map((s) => s.id)) as { series_id: number; path: string; library_id: number }[];
        for (const ep of epRows) {
          let list = epsBySeries.get(ep.series_id);
          if (!list) { list = []; epsBySeries.set(ep.series_id, list); }
          list.push(ep);
        }
      }
    }
    for (const s of needEpCheck) {
      const eps = epsBySeries.get(s.id) ?? [];
      if (!s.folder) {
        if (!eps.some((ep) => !this.locks!.isLocked(ep.path, ep.library_id))) continue;
      } else if (eps.length > 0 && !eps.some((ep) => !this.locks!.isLocked(ep.path, ep.library_id))) {
        continue;
      }
      titles.add(s.title);
    }
    return [...titles];
  }

  /** Targeted O(1) check that a single title still has at least one unlocked item or series (avoids O(N^2) full scans). */
  private hasUnlockedTitle(title: string): boolean {
    if (!this.locks) return true;
    const itemRows = this.db
      .prepare('SELECT path, library_id FROM items WHERE title = ?')
      .all(title) as { path: string; library_id: number }[];
    if (itemRows.some((r) => !this.locks!.isLocked(r.path, r.library_id))) return true;
    const seriesRows = this.db
      .prepare('SELECT id, folder, library_id FROM series WHERE title = ?')
      .all(title) as { id: number; folder: string | null; library_id: number }[];
    const epStmt = this.db.prepare('SELECT path, library_id FROM items WHERE series_id = ?');
    for (const s of seriesRows) {
      if (this.locks.isLocked(s.folder ?? '', s.library_id)) continue;
      const eps = epStmt.all(s.id) as { path: string; library_id: number }[];
      if (!s.folder) {
        if (eps.some((ep) => !this.locks!.isLocked(ep.path, ep.library_id))) return true;
      } else if (eps.length === 0 || eps.some((ep) => !this.locks!.isLocked(ep.path, ep.library_id))) {
        return true;
      }
    }
    return false;
  }

  currentStatus(): TranslateStatus {
    const translated = (this.db.prepare('SELECT COUNT(*) AS n FROM translations').get() as { n: number }).n;
    return { ...this.status, translated, pending: this.status.running ? this.status.total - this.status.done : this.pendingTitles().length };
  }

  /** Translate whatever is new, when the setting is on. Safe to call often: a running pass picks up new titles after. */
  paused = false;
  /** Whether to wait before the next title: someone is pairing a device. */
  quiet: () => boolean = () => false;

  schedule() {
    if (this.paused) return;
    if (this.stopped || !this.settings().translateTitles) return;
    if (this.status.running) {
      this.again = true;
      return;
    }
    const start = () => { void this.run(); };
    if (this.locks) this.locks.unscoped(start);
    else start();
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
  }

  private async run() {
    const titles = this.pendingTitles();
    this.status = { ...this.status, running: true, done: 0, total: titles.length, error: null };
    const save = this.db.prepare('INSERT OR REPLACE INTO translations (source, english, sort_key, translated_at) VALUES (?, ?, ?, ?)');
    try {
      for (const title of titles) {
        while (this.quiet() && !this.stopped && !this.paused) await new Promise((r) => setTimeout(r, 5000).unref());
        if (this.paused || this.stopped || !this.settings().translateTitles) break;
        if (this.locks && !this.hasUnlockedTitle(title)) {
          this.status.total = Math.max(this.status.done, this.status.total - 1);
          continue;
        }
        const english = await this.translate(title);
        if (english) save.run(title, english, sortTitle(english), now());
        this.status.done++;
      }
    } catch (err) {
      this.status.error = (err as Error).message;
    } finally {
      this.abort = null;
      this.status.running = false;
      this.status.finishedAt = now();
    }
    if (this.again && !this.status.error) {
      this.again = false;
      this.schedule();
    }
  }

  private async translate(title: string): Promise<string | null> {
    const { ollamaUrl, translateModel } = this.settings();
    const endpoint = resolveLocalModelEndpoint(ollamaUrl, { hermesHome: this.hermesHome });
    let model = translateModel.trim();
    if (!model) {
      const models = await fetchV1Models(endpoint.baseUrl, endpoint.apiKey, this.fetchImpl);
      model = models?.[0] ?? DEFAULT_LOCAL_MODEL;
    }
    this.abort = new AbortController();
    const timer = setTimeout(() => this.abort?.abort(), 120_000);
    const url = new URL(`${endpoint.baseUrl}/chat/completions`);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
    const payload = {
      model,
      stream: false,
      temperature: 0,
      messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: title }],
    };
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        signal: this.abort.signal,
        body: JSON.stringify(payload),
      });
    } catch {
      throw new Error(`Local llama-server isn’t answering at ${endpoint.baseUrl}. Make sure llama-server is running on this computer.`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 404) {
      throw new Error(`Local llama-server doesn’t have the model “${model}”. Load or download that GGUF model in llama-server.`);
    }
    if (!res.ok) throw new Error(`Local llama-server returned an error (${res.status}).`);
    const body = await res.json() as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content ?? '';
    return cleanReply(content);
  }
}
