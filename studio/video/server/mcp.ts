import { editAudio } from './audioedit.js';
import { audioEditSchema } from '../shared/audioedit.js';
import { photoSchema, screenshotSchema } from '../shared/photo.js';
import type { Photos } from './photos.js';
import { recordingSchema } from '../shared/recording.js';
import type { Recorder } from './recording.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Express, Request, Response } from 'express';
import {
  operationSchema,
  singleOperationSchema,
  clipPatchSchema,
  markersToChapters,
} from '../shared/model.js';
import { detectClipScenes, detectClipSilence, extractFrameAt } from './analysis-tools.js';
import { mediaDir, dataDir, type EditorStore } from './store.js';
import { exportProject, type JobQueue } from './process.js';
import type { ProjectLibrary } from './projects.js';

import { exportSchema, exportPresets } from '../shared/export.js';
export { exportSchema } from '../shared/export.js';
export const approvedRoots = [
  mediaDir,
  ...(process.env.VIDEO_EDITOR_ALLOWED_MEDIA_DIRS ?? '').split(path.delimiter).filter(Boolean),
].map((p) => fs.realpathSync(path.resolve(p)));
function approvedFile(file: string) {
  const real = fs.realpathSync(path.resolve(file));
  if (
    !approvedRoots.some((root) => {
      const rel = path.relative(root, real);
      return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    })
  )
    throw Error(
      'This file is outside the approved media locations. Import it through the editor or configure VIDEO_EDITOR_ALLOWED_MEDIA_DIRS.'
    );
  if (!fs.statSync(real).isFile()) throw Error('Choose a media file.');
  return real;
}
const result = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
});
export function installMcp(
  app: Express,
  store: EditorStore,
  queue: JobQueue,
  token: string,
  library: ProjectLibrary,
  recorder: Recorder,
  photos: Photos
) {
  const factory = () => {
    const server = new McpServer({ name: 'opencutstudio-video-editor', version: '1.0.0' });
    const wrap = (fn: (args: any) => unknown) => async (args: any) => {
      try {
        return result(await fn(args));
      } catch (err) {
        return {
          ...result({ error: err instanceof Error ? err.message : String(err) }),
          isError: true,
        };
      }
    };
    server.registerResource(
      'project',
      'opencutstudio://project',
      {
        description: 'Current project, media, tracks, clips, selection, jobs, and undo state',
        mimeType: 'application/json',
      },
      async () => ({
        contents: [
          {
            uri: 'opencutstudio://project',
            mimeType: 'application/json',
            text: JSON.stringify(store.state()),
          },
        ],
      })
    );
    server.registerTool(
      'get_editor_context',
      {
        description:
          'Read the active approved project, media library, tracks, clips, selection, job progress and approved import locations.',
        inputSchema: {},
      },
      wrap(() => ({ ...store.state(), approvedMediaLocations: approvedRoots }))
    );
    server.registerTool(
      'take_screenshot',
      {
        description:
          'Save a PNG to the active media library. Choose timeline with time in seconds, or editor/desktop with optional delay of 0–10 seconds. Screen capture requires local confirmation unless explicitly enabled. Returns mediaId, file and media.',
        inputSchema: screenshotSchema.shape,
      },
      wrap((args) => photos.screenshot(args))
    );
    server.registerTool(
      'edit_photo',
      {
        description:
          'Save a new image from an active project image mediaId. Crop in original upright pixels, flip before clockwise rotation, adjust brightness, contrast and saturation (-100 to 100), resize by final width with aspect preserved. PNG, JPEG or WebP. Returns mediaId, file and media. Preserves the original.',
        inputSchema: photoSchema.shape,
      },
      wrap((args) => photos.edit(args))
    );
    server.registerTool(
      'edit_audio',
      {
        description:
          'Save a new audio copy of an active audio or video mediaId. Start and end use original seconds. Fades use output seconds. Adjust gainDb, speed (pitch preserved), pan (-1 left to 1 right) and noiseReduction. Format wav, flac or mp3. Poll get_job with the returned id. On success result is the mediaId and savedTo is the file path.',
        inputSchema: audioEditSchema.shape,
      },
      wrap((args) => editAudio(store, queue, args))
    );
    server.registerTool(
      'start_recording',
      {
        description:
          'Record desktop (including notifications) or editor video to MP4 with optional system audio (off by default). Choose microphone or system for audio-only WAV. Requires local confirmation unless explicitly enabled. Stops after seconds (1–21600, default 3600) or stop_recording. Check get_recording_status for capabilities and result.',
        inputSchema: recordingSchema.shape,
      },
      wrap((args) => recorder.start(args))
    );
    server.registerTool(
      'get_recording_status',
      {
        description:
          'Read capture availability, audio input, active recording and last saved MP4 or WAV path and mediaId.',
        inputSchema: {},
      },
      wrap(() => recorder.state)
    );
    server.registerTool(
      'stop_recording',
      {
        description:
          'Finish the current recording and return its mediaId and MP4 or WAV file. Pass the start id to avoid stopping a different capture.',
        inputSchema: { id: z.string().uuid().optional() },
      },
      wrap(({ id }) => recorder.stop(id))
    );
    server.registerTool(
      'list_projects',
      {
        description:
          'List registered video workspaces. Use each workspace id with get_project_context and edit_saved_project to work on separate videos without switching the editor.',
        inputSchema: {},
      },
      wrap(() => ({ projects: library.list(), activeDirectory: dataDir }))
    );
    server.registerTool(
      'get_project_context',
      {
        description:
          'Read the exact registered workspace by id, including its timeline and revision. Does not switch the editor.',
        inputSchema: { projectId: z.string() },
      },
      wrap(({ projectId }) => ({
        project:
          path.relative(library.directory(projectId), dataDir) === ''
            ? store.project
            : library.read(projectId).project,
        projectDirectory: library.directory(projectId),
      }))
    );
    server.registerTool(
      'edit_saved_project',
      {
        description:
          'Edit a specific registered workspace without switching the visible editor or affecting other videos. Read its context first and pass expectedRevision to prevent competing assistants overwriting newer edits. Supports the same undoable timeline operations as edit_project; imports and exports still use the active editor.',
        inputSchema: {
          projectId: z.string(),
          expectedRevision: z.number().int().min(0),
          operation: operationSchema,
        },
      },
      wrap(({ projectId, expectedRevision, operation }) => {
        if (path.relative(library.directory(projectId), dataDir) !== '')
          return library.edit(projectId, operation, expectedRevision);
        if (store.project.revision !== expectedRevision)
          throw Error('This project changed. Read its context again before editing.');
        return store.operate(operation);
      })
    );
    server.registerTool(
      'edit_project',
      {
        description:
          'Run an undoable editing operation through the same engine as the UI. Supports selection, add/move/trim/split/delete/duplicate/detach clips, setClipSpeed (0.25–4x, preserves source span and clip start), setAspectRatio (16:9, 9:16, 1:1, 21:9, 4:5, 2:3, 4:3; disables automatic matching), audio, crop, text, transitions, tracks, settings and rename. Locked tracks reject edits. Dissolves use overlapping clips with transition=dissolve.',
        inputSchema: { operation: operationSchema },
      },
      wrap(({ operation }) => store.operate(operation))
    );
    server.registerTool(
      'measure_audio',
      {
        description:
          'Measure whole-timeline and individual clip integrated loudness (LUFS), true peak (dBTP), and loudness range (LU). Includes trims, speed, gain, fades, overlaps, and mutes, before the export limiter. Returns a background job; poll get_job for audioAnalysis. Null loudness means silence or insufficient audio. Results include signatures to identify stale measurements.',
        inputSchema: {},
      },
      wrap(() => queue.analyzeAudio())
    );
    server.registerTool(
      'match_audio_level',
      {
        description:
          'Match a measured clip to a target LUFS with an undoable volume edit. Requires a completed measure_audio job. Rejects stale measurements and locked tracks. Gain is capped by a -1 dBTP clip ceiling and the editor volume limit; overlapping clips can still overload the mix, so measure again afterward.',
        inputSchema: {
          jobId: z.string(),
          clipId: z.string(),
          target: z.number().finite().min(-36).max(-5),
        },
      },
      wrap(({ jobId, clipId, target }) => queue.matchAudio(jobId, clipId, target))
    );
    server.registerTool(
      'update_clip',
      {
        description:
          'Adjust trim, start, track, volume/mute/fades, title font/size/color/position, crop/scale/rotate/visual adjustments or transitions. Changes appear in the editor and support undo.',
        inputSchema: { clipId: z.string(), patch: clipPatchSchema },
      },
      wrap(({ clipId, patch }) => store.operate({ type: 'updateClip', clipId, patch }))
    );
    server.registerTool(
      'import_media',
      {
        description:
          'Import a local file from an approved media location in the background. Source files are copied and never deleted. Returns a job ID; poll get_job for progress.',
        inputSchema: { path: z.string().min(1) },
      },
      wrap(({ path: source }) => {
        const file = approvedFile(source);
        return queue.import(file, path.basename(file));
      })
    );
    server.registerTool(
      'retry_media_preparation',
      {
        description:
          'Retry optional thumbnail, waveform and browser preview preparation. Keeps imported originals.',
        inputSchema: { mediaId: z.string() },
      },
      wrap(({ mediaId }) => queue.prepare(mediaId))
    );
    server.registerTool(
      'add_text',
      {
        description:
          'Add an editable title at a timeline time, with an optional duration and track.',
        inputSchema: {
          text: z.string().min(1).max(500),
          start: z.number().min(0),
          duration: z.number().positive().optional(),
          trackId: z.string().optional(),
        },
      },
      wrap((args) => store.operate({ type: 'addText', ...args }))
    );
    server.registerTool(
      'undo',
      { description: 'Undo the last UI or MCP editing action.', inputSchema: {} },
      wrap(() => store.undo())
    );
    server.registerTool(
      'redo',
      { description: 'Redo the last undone action.', inputSchema: {} },
      wrap(() => store.redo())
    );
    server.registerTool(
      'save_project',
      {
        description:
          'Save the active project to its local autosave and an additional timestamped .ocut project file. Never overwrites another file.',
        inputSchema: {},
      },
      wrap(() => {
        store.persist();
        const file = path.join(dataDir, `project-${Date.now()}.ocut`);
        fs.writeFileSync(file, JSON.stringify(store.project, null, 2));
        return { path: file, revision: store.project.revision };
      })
    );
    server.registerTool(
      'start_export',
      {
        description:
          'Queue a validated MP4, HEVC MP4, WebM, ProRes MOV or WAV export of a project snapshot. Defaults to High quality, 60 fps and project size when omitted. Requires explicit user confirmation before setting overwriteConfirmed=true. Exports are restricted to the app exports folder. Returns job ID; use get_job or cancel_job.',
        inputSchema: exportSchema.shape,
      },
      wrap((args) => {
        const snapshot = structuredClone(store.project);
        return queue.enqueue(
          'export',
          `${snapshot.name}.${exportPresets[(args.preset as keyof typeof exportPresets) ?? 'mp4'].extension}`,
          (signal, progress, report) => exportProject(snapshot, args, signal, progress, report)
        );
      })
    );
    server.registerTool(
      'get_job',
      {
        description:
          'Read background import, export, preparation or audio analysis status, percentage, result, or error.',
        inputSchema: { jobId: z.string() },
      },
      wrap(({ jobId }) => {
        const job = store.jobs.find((j) => j.id === jobId);
        if (!job) throw Error('Job not found.');
        return job;
      })
    );
    server.registerTool(
      'cancel_job',
      {
        description:
          'Cancel an active or queued import, export, preparation or audio analysis. Existing exported files and original source media remain intact.',
        inputSchema: { jobId: z.string() },
      },
      wrap(({ jobId }) => {
        queue.cancel(jobId);
        return { cancelled: jobId };
      })
    );
    server.registerTool(
      'batch_edit',
      {
        description:
          'Execute multiple editing operations atomically as a single undoable transaction.',
        inputSchema: { operations: z.array(singleOperationSchema).min(1).max(200) },
      },
      wrap(({ operations }) => store.operate({ type: 'batch', operations }))
    );
    server.registerTool(
      'detect_silence',
      {
        description:
          'Detect silent spans inside an audio or video clip using FFmpeg silencedetect. Returns timeline-aligned start/end/duration spans.',
        inputSchema: {
          clipId: z.string(),
          noiseDb: z.number().min(-80).max(-5).optional(),
          minDuration: z.number().min(0.1).max(30).optional(),
        },
      },
      wrap(async ({ clipId, noiseDb, minDuration }) => ({
        clipId,
        spans: await detectClipSilence(store.project, clipId, { noiseDb, minDuration }),
      }))
    );
    server.registerTool(
      'detect_scenes',
      {
        description:
          'Detect scene cuts inside a video clip using FFmpeg scdet. Returns timeline timestamps suitable for splitClip.',
        inputSchema: {
          clipId: z.string(),
          threshold: z.number().min(2).max(80).optional(),
        },
      },
      wrap(async ({ clipId, threshold }) => ({
        clipId,
        cuts: await detectClipScenes(store.project, clipId, threshold),
      }))
    );
    server.registerTool(
      'get_frame_at',
      {
        description:
          'Extract a JPEG frame from the timeline at a given timestamp so you can visually inspect the video.',
        inputSchema: {
          time: z.number().min(0),
          width: z.number().int().min(160).max(1280).optional(),
        },
      },
      async ({ time, width }) => {
        try {
          const frame = await extractFrameAt(store.project, time, width ?? 640);
          return {
            content: [
              { type: 'image' as const, data: frame.base64, mimeType: frame.mimeType },
              {
                type: 'text' as const,
                text: JSON.stringify({ time: frame.time, clipId: frame.clipId ?? null }),
              },
            ],
          };
        } catch (err) {
          return {
            ...result({ error: err instanceof Error ? err.message : String(err) }),
            isError: true,
          };
        }
      }
    );
    server.registerTool(
      'export_chapters',
      {
        description: 'Format project timeline markers as YouTube chapter timestamps.',
        inputSchema: {},
      },
      wrap(() => ({ chapters: markersToChapters(store.project.markers ?? []) }))
    );
    server.registerTool(
      'clean_unused_media',
      {
        description:
          'Remove unreferenced media assets and their caches from the active project to reclaim disk space.',
        inputSchema: {},
      },
      wrap(() => store.cleanUnusedMedia())
    );
    return server;
  };
  app.all('/mcp', async (req: Request, res: Response) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.status(401).json({ error: 'A valid editor connection token is required.' });
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).set('Allow', 'POST').json({ error: 'Use Streamable HTTP POST requests.' });
      return;
    }
    store.lastConnection = Date.now();
    if (req.body?.method === 'initialize')
      store.lastClient = String(req.body.params?.clientInfo?.name ?? 'MCP client').slice(0, 100);
    store.broadcast();
    const server = factory(),
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent)
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
