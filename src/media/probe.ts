import fs from 'node:fs';
import path from 'node:path';
import type { Catalog } from '../catalog.ts';
import type { ConfigStore } from '../config.ts';
import type { ItemRow } from '../db.ts';
import type { FFmpeg } from '../ffmpeg.ts';
import { HttpError } from '../http.ts';

/**
 * What playback has to find out before it can decide: whether a file can be read, and whether this computer can
 * upscale. What is in a file was found out when it was scanned (src/scanner.ts).
 */
export class MediaProbe {
  private catalog: Catalog;
  private ff: FFmpeg;
  private store: ConfigStore;
  private upscaleAvailable = false;
  private upscaleReason: string | null = null;
  private upscalePending: Promise<void> | null = null;

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore) {
    this.catalog = catalog;
    this.ff = ff;
    this.store = store;
  }

  /** Upscaling is turned on, and was found to work here. */
  get upscale() {
    return this.store.config.upscale && this.upscaleAvailable;
  }

  /** Re-run the libplacebo GPU probe and cache the result for synchronous playback decisions. */
  refreshUpscale(): Promise<void> {
    const p = this.ff.upscaleWorks().then(
      (res) => {
        this.upscaleAvailable = res.ok;
        this.upscaleReason = res.reason;
      },
      () => {
        this.upscaleAvailable = false;
        this.upscaleReason = 'ffmpeg lacks libplacebo';
      },
    );
    this.upscalePending = p;
    return p;
  }

  /** Wait for any in-flight upscale probe to settle, then return the current status. */
  async readyUpscaleStatus(): Promise<{ enabled: boolean; available: boolean; reason: string | null }> {
    if (this.upscalePending) await this.upscalePending;
    return this.upscaleStatus();
  }

  upscaleStatus(): { enabled: boolean; available: boolean; reason: string | null } {
    return {
      enabled: this.store.config.upscale,
      available: this.upscaleAvailable,
      reason: this.upscaleReason,
    };
  }

  /** Fail fast with an actionable message when a media file or its library folder is unreachable on disk. */
  ensureReadableFile(item: Pick<ItemRow, 'path' | 'library_id'>) {
    const unavailable = () => new HttpError(
      503, 'The drive or folder for this library is not connected right now. Reconnect or mount it, then try again.', 'SOURCE_UNAVAILABLE',
    );
    const root = this.catalog.getLibrary(item.library_id)?.paths.find((p) => {
      const relative = path.relative(p, item.path);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    const mount = root && this.catalog.rootMounts(item.library_id).get(root);
    if (mount) {
      try {
        if (fs.statSync(mount).dev === fs.statSync(path.dirname(mount)).dev) throw unavailable();
      } catch {
        throw unavailable();
      }
    }
    try {
      fs.accessSync(item.path, fs.constants.R_OK);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new HttpError(403, 'Rubicon does not have permission to read this video file.');
      }
      if (root && (!fs.existsSync(root) || this.catalog.listRootScans(item.library_id)
        .some((record) => record.root === root && (record.state === 'offline' || record.state === 'confirmationRequired')))) throw unavailable();
      throw new HttpError(404, 'This video file is no longer on disk. Rescan the library if it was moved or removed.', 'SOURCE_UNAVAILABLE');
    }
  }
}
