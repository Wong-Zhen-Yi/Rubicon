import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config, ConfigStore } from '../config.ts';
import { buildTranscodeArgs, type FFmpeg, type TranscodeRequest } from '../ffmpeg.ts';
import { HttpError } from '../http.ts';
import type { PlaySession } from './sessions.ts';

/** Runs ffmpeg conversions: how many at once, with which encoder, and streaming one straight to a response. */
export class Transcoder {
  private ff: FFmpeg;
  private store: ConfigStore;
  readonly transcodes = new Set<ChildProcess>();
  /** Slots reserved across an await before the ffmpeg child is added to `transcodes`. */
  private pendingTranscodes = 0;
  private warnedHw = new Set<string>();

  constructor(ff: FFmpeg, store: ConfigStore) {
    this.ff = ff;
    this.store = store;
  }

  get busy() {
    return this.transcodes.size > 0 || this.pendingTranscodes > 0;
  }

  private transcodeSlotsFull() {
    return this.transcodes.size + this.pendingTranscodes >= this.store.config.maxTranscodes;
  }

  takeTranscodeSlot() {
    if (this.transcodeSlotsFull()) return false;
    this.pendingTranscodes++;
    return true;
  }

  releaseTranscodeSlot() {
    if (this.pendingTranscodes > 0) this.pendingTranscodes--;
  }

  beginTranscode(child: ChildProcess) {
    this.transcodes.add(child);
    this.releaseTranscodeSlot();
  }

  rejectTranscodeBusy(sess: PlaySession | null = null): never {
    const message = 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.';
    if (sess) {
      sess.errorStatus = 503;
      sess.error = message;
    }
    throw new HttpError(503, message, 'CAPACITY_BUSY');
  }

  /** Takes a slot unless one is already reserved. */
  ensureTranscodeSlot() {
    return this.pendingTranscodes > 0 || this.takeTranscodeSlot();
  }

  /**
   * Stream progressive MP4 or WebM. Waits for the first output bytes before committing HTTP 200,
   * and automatically falls back from hardware encoding to CPU if the hardware encoder fails on startup.
   */
  async streamProgressive(
    req: IncomingMessage,
    res: ServerResponse,
    itemId: number,
    request: TranscodeRequest,
    sess: PlaySession | null,
  ) {
    const headers = {
      'Content-Type': `video/${request.format}`,
      'Cache-Control': 'no-store',
      'X-Transcode-Video': request.copyVideo ? 'copy' : 'encode',
      'X-Transcode-Audio': request.copyAudio ? 'copy' : 'encode',
    };
    if (req.method === 'HEAD') {
      if (this.transcodeSlotsFull()) this.rejectTranscodeBusy();
      res.writeHead(200, headers);
      res.end();
      return;
    }
    if (!this.takeTranscodeSlot()) this.rejectTranscodeBusy(sess);
    let encodeCfg: Config;
    try {
      encodeCfg = await this.encodeConfig(request);
    } catch (err) {
      this.releaseTranscodeSlot();
      throw err;
    }

    const runAttempt = (cfg: Config, activeReq: TranscodeRequest) => new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      // The first attempt uses the slot taken above; a hardware/upscale retry needs a fresh one.
      if (!this.ensureTranscodeSlot()) {
        return resolve({ ok: false, error: 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.' });
      }
      if (sess) sess.hwAccelUsed = cfg.hwAccel;
      let child: ChildProcess;
      try {
        child = this.ff.spawnStream(buildTranscodeArgs(activeReq, cfg));
      } catch (err) {
        this.releaseTranscodeSlot();
        return resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      this.beginTranscode(child);
      if (sess) sess.child = child;
      let stderr = '';
      let started = false;
      let settled = false;
      const done = (result: { ok: true } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      const stop = () => {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      };
      res.once('close', stop);

      child.stdout!.once('data', (firstChunk: Buffer) => {
        if (res.destroyed) {
          stop();
          return done({ ok: true });
        }
        started = true;
        res.writeHead(200, headers);
        res.write(firstChunk);
        child.stdout!.pipe(res);
        done({ ok: true });
      });

      child.on('error', (err) => {
        this.transcodes.delete(child);
        res.off('close', stop);
        console.error(`[transcode] could not start ffmpeg: ${err.message}`);
        if (started) {
          if (!res.writableEnded) res.end();
        } else {
          done({ ok: false, error: `could not start ffmpeg: ${err.message}` });
        }
      });

      child.on('close', (code) => {
        this.transcodes.delete(child);
        res.off('close', stop);
        if (started) {
          if (code && code !== 255 && !res.destroyed) {
            console.error(`[transcode] ffmpeg exited with ${code} for item ${itemId}: ${stderr.replaceAll(activeReq.input, '<file>').trim()}`);
          }
          if (!res.writableEnded) res.end();
        } else if (res.destroyed) {
          done({ ok: true });
        } else {
          const detail = stderr.replaceAll(activeReq.input, '<file>').trim();
          done({ ok: false, error: `ffmpeg exited with ${code}: ${detail}` });
        }
      });
    });

    let activeReq = request;
    if (activeReq.upscaleTo) {
      const shadersAvailable = activeReq.shadersAvailable ?? (await this.ff.upscaleWorks()).shaders;
      activeReq = {
        ...activeReq,
        upscalePreset: activeReq.upscalePreset ?? this.store.config.upscalePreset,
        shaderCacheDir: activeReq.shaderCacheDir === undefined ? this.store.path('cache', 'placebo') : activeReq.shaderCacheDir,
        shadersAvailable,
      };
    }
    let result = await runAttempt(encodeCfg, activeReq);
    if (
      !result.ok &&
      activeReq.upscaleTo &&
      !res.destroyed &&
      fs.existsSync(activeReq.input)
    ) {
      console.error(`[transcode] upscaling failed for item ${itemId}; retrying without it.`);
      if (sess) sess.upscaleFallback = true;
      activeReq = {
        ...activeReq,
        upscaleTo: null,
        videoKbps: activeReq.baseVideoKbps ?? activeReq.videoKbps,
        needs: activeReq.needs ? { ...activeReq.needs, upscale: false } : undefined,
      };
      if (sess) sess.request = activeReq;
      result = await runAttempt(encodeCfg, activeReq);
    }
    if (
      !result.ok &&
      encodeCfg.hwAccel !== 'none' &&
      !res.destroyed &&
      fs.existsSync(activeReq.input)
    ) {
      console.error(`[transcode] ${encodeCfg.hwAccel} failed for item ${itemId}; retrying with processor.`);
      if (sess) sess.hwFallback = true;
      result = await runAttempt({ ...encodeCfg, hwAccel: 'none' }, activeReq);
    }
    if (!result.ok && !res.destroyed) {
      console.error(`[transcode] progressive conversion of item ${itemId} failed: ${result.error}`);
      if (sess) {
        sess.done = true;
        sess.errorStatus = 500;
        sess.error = 'The server could not convert this video. Check the server log for ffmpeg errors.';
      }
      throw new HttpError(500, 'The server could not convert this video. Check the server log for ffmpeg errors.');
    }
  }

  /** Settings for a conversion, with `hwAccel` set to the encoder that can do it on this computer. */
  async encodeConfig(req: TranscodeRequest): Promise<Config> {
    const cfg = this.store.config;
    if (req.copyVideo) return { ...cfg, hwAccel: 'none' };
    const needs = req.needs ?? { codec: req.format === 'webm' ? 'vp8' : 'h264' };
    const encoder = await this.ff.pickEncoder(needs);
    if (encoder.id !== cfg.hwAccel && !this.warnedHw.has(cfg.hwAccel) && !(await this.ff.chosenEncoderWorks())) {
      this.warnedHw.add(cfg.hwAccel);
      console.error(`[transcode] The ${cfg.hwAccel} encoder is not available on this computer; converting with ${encoder.id === 'none' ? 'the processor' : encoder.id}.`);
    }
    return { ...cfg, hwAccel: encoder.id };
  }
}
