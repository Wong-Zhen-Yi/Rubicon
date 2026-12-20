import type { DatabaseSync } from 'node:sqlite';
import { ensureCatalogTables } from './catalog.ts';
import { now } from './db.ts';
import { sortTitle } from './parse.ts';

// English titles for videos named in other scripts. Each title is translated once by a model running in
// Ollama on this computer, then kept in library.db, keyed by the original text, so rescans, renamed
// folders and duplicate titles never translate the same text twice. Nothing goes to an online service:
// the Ollama address must be this computer (see isLocalOllama).

export interface TranslateSettings {
  translateTitles: boolean;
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

/** Letters outside the Latin script, such as Japanese, Chinese, Korean, Cyrillic, Greek, Arabic or Thai. */
const FOREIGN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

/** Titles written in Latin letters are left alone: most are English already, and a model would "fix" them. */
export function needsTranslation(title: string): boolean {
  return FOREIGN_LETTER.test(title);
}

/** The Ollama address must be this computer, so titles never leave it. */
export function isLocalOllama(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** Discover models available on a local OpenAI-compatible (/v1/models) or Ollama (/api/tags) server. */
export async function listLocalModels(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  if (!isLocalOllama(baseUrl)) return [];
  const trimmed = baseUrl.replace(/\/+$/, '');
  const root = trimmed.replace(/\/v1$/i, '');
  const urls = [`${root}/v1/models`, `${root}/api/tags`];
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      if (!res.ok) continue;
      const body = await res.json() as { data?: { id?: string }[]; models?: { name?: string; model?: string }[] };
      const names = [
        ...(Array.isArray(body.data) ? body.data.map((m) => m?.id) : []),
        ...(Array.isArray(body.models) ? body.models.map((m) => m?.name ?? m?.model) : []),
      ].filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
      if (names.length) return [...new Set(names)];
    } catch {
      // Try next endpoint or fall back to empty list.
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

/** True when the configured local endpoint targets an OpenAI-compatible /v1 base URL (Hermes Agent style). */
function isOpenAiCompatUrl(url: string): boolean {
  try {
    return /\/v1\/?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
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
  private stopped = false;
  private again = false;
  private abort: AbortController | null = null;
  status: TranslateStatus = { running: false, done: 0, total: 0, pending: 0, translated: 0, error: null, finishedAt: null };

  constructor(db: DatabaseSync, settings: () => TranslateSettings, fetchImpl: typeof fetch = fetch) {
    this.db = db;
    this.settings = settings;
    this.fetchImpl = fetchImpl;
    ensureCatalogTables(db);
  }

  /** Library titles that still need an English version. */
  pendingTitles(): string[] {
    const rows = this.db.prepare(`
      SELECT title FROM items WHERE title NOT IN (SELECT source FROM translations)
      UNION SELECT title FROM series WHERE title NOT IN (SELECT source FROM translations)`).all() as { title: string }[];
    return rows.map((r) => r.title).filter(needsTranslation);
  }

  currentStatus(): TranslateStatus {
    const translated = (this.db.prepare('SELECT COUNT(*) AS n FROM translations').get() as { n: number }).n;
    return { ...this.status, translated, pending: this.status.running ? this.status.total - this.status.done : this.pendingTitles().length };
  }

  /** Translate whatever is new, when the setting is on. Safe to call often: a running pass picks up new titles after. */
  paused = false;

  schedule() {
    if (this.paused) return;
    if (this.stopped || !this.settings().translateTitles) return;
    if (this.status.running) {
      this.again = true;
      return;
    }
    void this.run();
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
        if (this.paused || this.stopped || !this.settings().translateTitles) break;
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
    if (!isLocalOllama(ollamaUrl)) throw new Error('The Ollama address must be on this computer (localhost or 127.0.0.1).');
    this.abort = new AbortController();
    const timer = setTimeout(() => this.abort?.abort(), 120_000);
    const openAi = isOpenAiCompatUrl(ollamaUrl);
    const endpoint = openAi
      ? new URL(`${ollamaUrl.replace(/\/+$/, '')}/chat/completions`)
      : new URL('/api/chat', ollamaUrl);
    const payload = openAi
      ? {
          model: translateModel,
          stream: false,
          temperature: 0,
          messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: title }],
        }
      : {
          model: translateModel,
          stream: false,
          think: false,
          keep_alive: '15s', // Free the model's memory soon after the last title.
          options: { temperature: 0 },
          messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: title }],
        };
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: this.abort.signal,
        body: JSON.stringify(payload),
      });
    } catch {
      throw new Error(openAi
        ? `Local model server isn’t answering at ${ollamaUrl}. Make sure your local OpenAI-compatible server is running.`
        : `Ollama isn’t answering at ${ollamaUrl}. Install it from ollama.com and make sure it’s running.`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 404) {
      throw new Error(`Local model server doesn’t have the model “${translateModel}”. Run: ollama pull ${translateModel}`);
    }
    if (!res.ok) throw new Error(`Local model server returned an error (${res.status}).`);
    const body = await res.json() as { message?: { content?: string }; choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content ?? body.message?.content ?? '';
    return cleanReply(content);
  }
}
