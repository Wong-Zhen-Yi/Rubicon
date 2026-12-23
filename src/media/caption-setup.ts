import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ConfigStore } from '../config.ts';
import type { CaptionSetupStatus } from '../contracts/index.ts';
import { resolveHomebrewBinary, run } from '../ffmpeg.ts';

const RELEASE = 'b5907';
const RELEASE_URL = `https://github.com/ggml-org/whisper.cpp/releases/download/${RELEASE}`;
const MODEL = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin',
  bytes: 147951465,
  sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
};

interface Download {
  url: string;
  bytes: number;
  sha256: string;
}

function releaseArchive(name: string, executable: string, bytes: number, sha256: string) {
  return { url: `${RELEASE_URL}/${name}`, executable, bytes, sha256 };
}

const ARCHIVES: Record<string, ReturnType<typeof releaseArchive>> = {
  'linux-x64': releaseArchive('whisper-bin-ubuntu-x64.tar.gz', 'whisper-bin-ubuntu-x64/whisper-cli',
    10413708, 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd'),
  'linux-arm64': releaseArchive('whisper-bin-ubuntu-arm64.tar.gz', 'whisper-bin-ubuntu-arm64/whisper-cli',
    4623550, 'da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef'),
  'win32-x64': releaseArchive('whisper-bin-x64.zip', 'Release/whisper-cli.exe',
    9168428, 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'),
  'win32-arm64': releaseArchive('whisper-bin-win-cpu-arm64.zip', 'Release/whisper-cli.exe',
    4379517, '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd'),
};

class SetupError extends Error {}

/** Installs pinned releases into Rubicon's data folder and enables captions only after setup succeeds. */
export class CaptionSetup {
  private store: ConfigStore;
  private onInstalled: () => void;
  private controller = new AbortController();
  private work: Promise<void> | null = null;
  private message: string | null = null;
  private failed = false;

  constructor(store: ConfigStore, onInstalled: () => void) {
    this.store = store;
    this.onInstalled = onInstalled;
  }

  get busy() {
    return this.work !== null;
  }

  status(): CaptionSetupStatus {
    const { autoCaptions, whisperPath, captionModelPath } = this.store.config;
    const hasCustomModel = Boolean(captionModelPath && captionModelPath !== this.modelPath && fs.existsSync(captionModelPath));
    const installed = ((captionModelPath === this.modelPath && fs.existsSync(this.modelPath)) || hasCustomModel)
      && (!path.isAbsolute(whisperPath) || fs.existsSync(whisperPath));
    return {
      phase: this.work ? 'installing' : this.failed ? 'failed' : installed ? 'ready' : 'idle',
      enabled: Boolean(autoCaptions && captionModelPath),
      message: this.message,
      whisperPath, captionModelPath,
    };
  }

  start() {
    if (!this.work && !this.controller.signal.aborted) {
      if (this.status().phase === 'ready') {
        if (!this.store.config.autoCaptions) {
          this.store.update({ autoCaptions: true });
          this.onInstalled();
        }
        return this.status();
      }
      this.failed = false;
      this.message = 'Checking for whisper.cpp…';
      this.work = this.install(this.controller.signal).catch((err) => {
        this.failed = true;
        this.message = err instanceof SetupError ? err.message : 'Rubicon could not install automatic captions. Try again.';
      }).finally(() => { this.work = null; });
    }
    return this.status();
  }

  async stop() {
    this.controller.abort();
    await this.work;
  }

  private get modelPath() {
    return this.store.path('captions', 'ggml-base.bin');
  }

  private async install(signal: AbortSignal) {
    const original = this.store.config;
    const directory = this.store.path('captions');
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    const staging = await fs.promises.mkdtemp(path.join(directory, '.install-'));
    try {
      const whisperPath = await this.installRuntime(staging, original.whisperPath, signal);
      if (!await installedModel(this.modelPath, signal)) {
        this.message = 'Downloading the multilingual model (142 MiB)…';
        const model = path.join(staging, 'ggml-base.bin');
        await download(MODEL, model, 'the multilingual model', signal);
        await fs.promises.rename(model, this.modelPath);
      }
      signal.throwIfAborted();
      const current = this.store.config;
      if (current.whisperPath !== original.whisperPath || current.captionModelPath !== original.captionModelPath) {
        throw new SetupError('Caption settings changed during installation. Try again to use the downloaded files.');
      }
      this.store.update({ whisperPath, captionModelPath: this.modelPath, autoCaptions: true });
      this.onInstalled();
      this.message = null;
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async installRuntime(staging: string, configured: string, signal: AbortSignal) {
    const existing = configured || resolveHomebrewBinary('whisper-cli');
    if (await canRunWhisper(existing, signal)) return configured || (existing === 'whisper-cli' ? '' : existing);
    const platform = `${process.platform}-${process.arch}`;
    const archive = ARCHIVES[platform];
    if (!archive) {
      throw new SetupError(process.platform === 'darwin'
        ? 'Install whisper.cpp with Homebrew (brew install whisper-cpp), then retry, or enter the path to whisper-cli in advanced settings.'
        : 'A bundled whisper.cpp build is unavailable on this platform. Install whisper-cli and enter its path in advanced settings.');
    }
    const directory = this.store.path('captions', `whisper-${RELEASE}-${platform}`);
    const cached = path.join(directory, archive.executable);
    if (fs.existsSync(cached) && await canRunWhisper(cached, signal)) return cached;

    this.message = 'Downloading whisper.cpp…';
    const file = path.join(staging, 'whisper-archive');
    await download(archive, file, 'whisper.cpp', signal);
    this.message = 'Installing whisper.cpp…';
    const unpacked = path.join(staging, 'runtime');
    await fs.promises.mkdir(unpacked);
    const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
    const result = await run(tar, ['-xf', file, '-C', unpacked], { signal, timeoutMs: 60_000 }).catch(() => null);
    if (result?.code !== 0) throw new SetupError('Rubicon could not unpack whisper.cpp. Check that tar is available and try again.');
    if (!await canRunWhisper(path.join(unpacked, archive.executable), signal)) {
      throw new SetupError(process.platform === 'win32'
        ? 'The downloaded whisper.cpp build could not start. Check that the Microsoft Visual C++ Redistributable is installed, then retry.'
        : 'The downloaded whisper.cpp build could not run on this computer. Check the advanced settings to use a compatible build.');
    }
    // An incompatible cached build may still be referenced by a previous setup.
    const destination = fs.existsSync(directory) ? `${directory}-${randomUUID()}` : directory;
    await fs.promises.rename(unpacked, destination);
    return path.join(destination, archive.executable);
  }
}

async function canRunWhisper(bin: string, signal: AbortSignal) {
  const result = await run(bin, ['--help'], { signal, timeoutMs: 10_000 }).catch(() => null);
  return result?.code === 0 && /--output-vtt/.test(result.stderr + result.stdout)
    && /--translate/.test(result.stderr + result.stdout);
}

async function installedModel(file: string, signal: AbortSignal) {
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size !== MODEL.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex') === MODEL.sha256;
}

async function download(asset: Download, file: string, label: string, signal: AbortSignal) {
  const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(20 * 60_000)]);
  const hash = createHash('sha256');
  let size = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > asset.bytes) return callback(new Error('Download is larger than expected.'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    const res = await fetch(asset.url, { signal: downloadSignal });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error('Download failed.');
    }
    await pipeline(res.body, verify, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: downloadSignal });
  } catch {
    throw new SetupError(`Rubicon could not download ${label}. Check your internet connection and available disk space, then try again.`);
  }
  if (size !== asset.bytes || hash.digest('hex') !== asset.sha256) {
    throw new SetupError(`The download of ${label} could not be verified. Try again.`);
  }
}
