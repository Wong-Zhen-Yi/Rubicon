// Managed lazy launcher for Rubicon's embedded Video Studio (OpenCutStudio in studio/video/).
// Spawns on demand only when Video Studio is opened, binds to 127.0.0.1 on an ephemeral port,
// stores projects under <dataDir>/studio-video, and shuts down cleanly with Rubicon.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDEO_STUDIO_DIR = path.join(APP_ROOT, 'studio', 'video');

export interface VideoStudioStatus {
  present: boolean;
  installed: boolean;
  built: boolean;
  running: boolean;
  port: number | null;
  url: string | null;
  mcpUrl: string | null;
  mcpToken: string | null;
  error: string | null;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function probeHttp(url: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

export class VideoStudioManager {
  private dataDir: string;
  private ffmpegPath: () => string;
  private ffprobePath: () => string;
  private child: ChildProcess | null = null;
  private port: number | null = null;
  private token: string | null = null;
  private starting: Promise<VideoStudioStatus> | null = null;
  private lastError: string | null = null;
  private exitHooked = false;

  constructor(dataDir: string, ffmpegPath: () => string, ffprobePath: () => string) {
    this.dataDir = path.join(dataDir, 'studio-video');
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
  }

  private tsxBin(): string {
    const binName = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
    return path.join(VIDEO_STUDIO_DIR, 'node_modules', '.bin', binName);
  }

  status(includeSecret = false): VideoStudioStatus {
    const present = fs.existsSync(path.join(VIDEO_STUDIO_DIR, 'package.json'));
    const installed = present && fs.existsSync(this.tsxBin());
    const built = present && fs.existsSync(path.join(VIDEO_STUDIO_DIR, 'dist', 'index.html'));
    const running = Boolean(this.child && this.child.exitCode === null && this.port);
    const url = running && this.port ? `http://127.0.0.1:${this.port}` : null;
    return {
      present,
      installed,
      built,
      running,
      port: running ? this.port : null,
      url,
      mcpUrl: includeSecret && url ? `${url}/mcp` : null,
      mcpToken: includeSecret && running ? this.token : null,
      error: this.lastError,
    };
  }

  async start(includeSecret = true): Promise<VideoStudioStatus> {
    if (this.child && this.child.exitCode === null && this.port) {
      return this.status(includeSecret);
    }
    if (this.starting) {
      await this.starting;
      return this.status(includeSecret);
    }
    this.starting = this.launch().finally(() => {
      this.starting = null;
    });
    await this.starting;
    return this.status(includeSecret);
  }

  private async launch(): Promise<VideoStudioStatus> {
    this.lastError = null;
    const st = this.status(false);
    if (!st.present) {
      this.lastError = 'OpenCutStudio is missing from studio/video/.';
      return this.status(false);
    }
    if (!st.installed || !st.built) {
      this.lastError = 'Video Studio dependencies are not built yet. Run: cd studio/video && npm ci && npm run build';
      return this.status(false);
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    const tokenFile = path.join(this.dataDir, 'connection-token');
    const token = fs.existsSync(tokenFile)
      ? fs.readFileSync(tokenFile, 'utf8').trim()
      : randomBytes(24).toString('hex');
    if (!fs.existsSync(tokenFile)) {
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    }

    const port = await findFreePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: String(port),
      VIDEO_EDITOR_DATA_DIR: this.dataDir,
      VIDEO_EDITOR_MCP_TOKEN: token,
    };
    const ff = this.ffmpegPath();
    const fp = this.ffprobePath();
    if (ff) env.FFMPEG_PATH = ff;
    if (fp) env.FFPROBE_PATH = fp;

    const child = spawn(this.tsxBin(), ['server/index.ts'], {
      cwd: VIDEO_STUDIO_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBuf = '';
    child.stderr?.setEncoding('utf8').on('data', (d) => {
      stderrBuf = (stderrBuf + d).slice(-2000);
    });
    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.port = null;
      }
    });

    this.child = child;
    this.port = port;
    this.token = token;

    if (!this.exitHooked) {
      this.exitHooked = true;
      const clean = () => { void this.stop(); };
      process.once('exit', clean);
      process.once('SIGINT', clean);
      process.once('SIGTERM', clean);
    }

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        this.lastError = `Video Studio exited early (${child.exitCode}): ${stderrBuf.trim() || 'check ffmpeg and studio/video build.'}`;
        this.child = null;
        this.port = null;
        return this.status(false);
      }
      if (await probeHttp(`http://127.0.0.1:${port}/api/state`)) {
        return this.status(true);
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    await this.stop();
    this.lastError = 'Timed out waiting for OpenCutStudio backend to start.';
    return this.status(false);
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.port = null;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** Stream a local media file into OpenCutStudio's active project via multipart POST /api/media/import. */
  async importLocalFile(filePath: string, displayName?: string): Promise<unknown> {
    const st = await this.start(true);
    if (!st.running || !st.url) {
      throw new Error(st.error || 'Video Studio is not running.');
    }
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new Error('Source video file no longer exists on disk.');
    const filename = displayName || path.basename(abs);
    const boundary = `----RubiconImport${randomBytes(12).toString('hex')}`;
    const head = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${filename.replace(/"/g, '_')}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const stat = fs.statSync(abs);
    const totalLength = head.length + stat.size + tail.length;

    return new Promise((resolve, reject) => {
      const req = http.request(`${st.url}/api/media/import`, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalLength),
        },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (c) => (body += c));
        res.on('end', () => {
          let parsed: unknown = body;
          try { parsed = JSON.parse(body); } catch {}
          if ((res.statusCode ?? 500) >= 400) {
            const msg = typeof parsed === 'object' && parsed && 'error' in parsed ? String((parsed as any).error) : `Import failed (${res.statusCode}).`;
            return reject(new Error(msg));
          }
          resolve(parsed);
        });
      });
      req.on('error', reject);
      req.write(head);
      const stream = fs.createReadStream(abs);
      stream.on('error', (err) => {
        req.destroy(err);
        reject(err);
      });
      stream.on('end', () => req.end(tail));
      stream.pipe(req, { end: false });
    });
  }
}
