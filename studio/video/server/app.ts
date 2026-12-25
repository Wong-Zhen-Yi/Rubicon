import { editAudio, previewAudio } from './audioedit.js';
import { Photos } from './photos.js';
import { Recorder, type DesktopRecording } from './recording.js';
import express from 'express';
import { acceleration, initializeAcceleration, configureAcceleration } from './acceleration.js';
import multer from 'multer';
import { systemFonts } from './fonts.js';
import { z } from 'zod';
import { exportPresets, exportSchema } from '../shared/export.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  operationSchema,
  importPlacementSchema,
  markersToChapters,
  type ImportPlacement,
  type Job,
} from '../shared/model.js';
import { detectClipScenes, detectClipSilence, extractFrameAt } from './analysis-tools.js';
import { EditorStore, mediaDir, tempDir, exportDir, dataDir } from './store.js';
import { run, ffmpeg, ffprobe, exportProject, JobQueue } from './process.js';
import { seedDemo } from './demo.js';
import { installMcp, approvedRoots } from './mcp.js';
import { ProjectLibrary } from './projects.js';

export async function startEditorServer(
  options: {
    recording?: DesktopRecording;
    desktopGraphics?: typeof acceleration.desktop;
    port?: number;
    staticDir?: string;
    demoDir?: string;
    chooseMediaFiles?: () => Promise<string[]>;
    chooseProjectDirectory?: () => Promise<string | undefined>;
    chooseExportFile?: (name: string, extension: string) => Promise<string | undefined>;
    rememberProjectDirectory?: (directory: string) => Promise<void>;
    projectsFile?: string;
    connectionTokenFile?: string;
    chooseProjectLocation?: (existing: boolean) => Promise<string | undefined>;
    chooseProjectFile?: () => Promise<string | undefined>;
  } = {}
) {
  let port = options.port ?? Number(process.env.PORT ?? 4318);
  const staticDir = options.staticDir ?? path.resolve('dist');
  const app = express(),
    store = new EditorStore(),
    queue = new JobQueue(store);
  const recorder = new Recorder(store, queue, options.recording);
  const photos = new Photos(store, queue, recorder);
  const library = new ProjectLibrary(options.projectsFile ?? path.join(dataDir, 'projects.json'));
  library.remember(dataDir);
  const legacyTokenPath = path.join(dataDir, 'connection-token');
  const tokenPath = options.connectionTokenFile ?? legacyTokenPath;
  const token =
    process.env.VIDEO_EDITOR_MCP_TOKEN ??
    (fs.existsSync(tokenPath)
      ? fs.readFileSync(tokenPath, 'utf8').trim()
      : fs.existsSync(legacyTokenPath)
        ? fs.readFileSync(legacyTokenPath, 'utf8').trim()
        : randomBytes(32).toString('hex'));
  if (!fs.existsSync(tokenPath)) fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  app.disable('x-powered-by');
  let relocating: Promise<void> | undefined;
  let choosingDirectory = false;
  let activeWrites = 0;
  // Loopback binding + Host and Origin checks protect the local editor from DNS rebinding and cross-site writes.
  app.use((req, res, next) => {
    const host = req.hostname;
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
      res.status(403).json({ error: 'Only loopback hosts are allowed.' });
      return;
    }
    if (req.headers.origin) {
      try {
        const origin = new URL(req.headers.origin);
        if (
          !['127.0.0.1', 'localhost'].includes(origin.hostname) ||
          !['http:', 'https:'].includes(origin.protocol) ||
          ![String(port), '5173'].includes(origin.port)
        )
          throw Error();
      } catch {
        res.status(403).json({ error: 'Unapproved origin.' });
        return;
      }
    }
    next();
  });
  app.use((req, res, next) => {
    if (relocating) {
      res.status(503).json({ error: 'Opening the project folder. Please wait until it finishes.' });
      return;
    }
    if (req.method !== 'GET' && req.path !== '/api/storage/choose') {
      activeWrites++;
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          activeWrites--;
        }
      };
      res.once('finish', done);
      res.once('close', done);
    }
    next();
  });
  app.use(express.json({ limit: '12mb' }));
  app.get('/api/text/fonts', (req, res) =>
    res.json(
      systemFonts(
        String(req.query.names ?? '')
          .slice(0, 1000)
          .split(',')
      )
    )
  );
  // Stream media to disk without a size cap; multi-gigabyte sources are common in video editing.
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, tempDir),
    }),
    limits: { files: 20 },
  });
  const storageInfo = () => ({ directory: dataDir, canChoose: !!options.chooseProjectDirectory });
  app.get('/api/storage', (_req, res) => res.json(storageInfo()));
  app.post('/api/storage/choose', async (_req, res) => {
    if (!options.chooseProjectDirectory || !options.rememberProjectDirectory)
      throw Error('Folder selection is available in the desktop app.');
    if (choosingDirectory) throw Error('A folder selection is already open.');
    choosingDirectory = true;
    try {
      const directory = await options.chooseProjectDirectory();
      if (directory) {
        if (
          store.savingPhoto ||
          recorder.active ||
          activeWrites ||
          store.jobs.some((job) => ['queued', 'running'].includes(job.status))
        )
          throw Error(
            'Wait for photos, recordings, imports, exports, and edits to finish before changing folders.'
          );
        relocating = store.relocate(directory, options.rememberProjectDirectory);
        await relocating;
        library.remember(dataDir);
        approvedRoots[0] = fs.realpathSync(mediaDir);
      }
      res.json(storageInfo());
    } finally {
      relocating = undefined;
      choosingDirectory = false;
    }
  });
  const projectParents = new Map<string, string>();
  const projectsInfo = () => ({
    projects: library.list(),
    canChoose: !!options.chooseProjectLocation,
    canChooseFile: !!options.chooseProjectFile,
    directory: dataDir,
  });
  app.get('/api/projects', (_req, res) => res.json(projectsInfo()));
  app.get('/api/projects/:id/thumbnail', (req, res) => {
    const file = library.thumbnail(req.params.id);
    if (!file) return void res.status(404).end();
    res.sendFile(file);
  });
  app.post('/api/projects/location', async (_req, res) => {
    if (!options.chooseProjectLocation)
      throw Error('Folder selection is available in the desktop app.');
    if (choosingDirectory) throw Error('A folder selection is already open.');
    choosingDirectory = true;
    try {
      const directory = await options.chooseProjectLocation(false);
      if (!directory) return void res.json({ location: null });
      const id = randomBytes(24).toString('hex');
      projectParents.clear();
      projectParents.set(id, directory);
      res.json({ location: { id, directory } });
    } finally {
      choosingDirectory = false;
    }
  });
  const rememberProject = async (directory: string) => {
    library.remember(directory);
    await options.rememberProjectDirectory?.(directory);
  };
  const switchProject = async (work: () => Promise<void>) => {
    if (
      store.savingPhoto ||
      recorder.active ||
      activeWrites > 1 ||
      choosingDirectory ||
      store.jobs.some((job) => ['queued', 'running'].includes(job.status))
    )
      throw Error(
        'Wait for photos, recordings, imports, exports, and edits to finish before switching projects.'
      );
    relocating = work();
    try {
      await relocating;
      approvedRoots[0] = fs.realpathSync(mediaDir);
      recorder.reset();
      store.broadcast();
      queue.recover();
      exportDestinations.clear();
      return store.state();
    } finally {
      relocating = undefined;
    }
  };
  app.post('/api/projects/create', async (req, res) => {
    const parent = options.chooseProjectLocation
      ? projectParents.get(req.body.locationId)
      : req.body.parentDirectory;
    if (typeof parent !== 'string' || !path.isAbsolute(parent))
      throw Error('Choose a drive or folder for your project.');
    if (typeof req.body.name !== 'string') throw Error('Enter a project name.');
    res.json(
      await switchProject(async () => {
        const directory = await library.create(parent, req.body.name);
        await store.openDirectory(directory, rememberProject);
      })
    );
  });
  app.post('/api/projects/open', async (req, res) => {
    let cancelled = false;
    const state = await switchProject(async () => {
      let directory: string | undefined;
      if (req.body.id) directory = library.directory(req.body.id);
      else if (options.chooseProjectLocation) directory = await options.chooseProjectLocation(true);
      else throw Error('Select a project from the recent projects list.');
      if (directory) await store.openDirectory(directory, rememberProject);
      else cancelled = true;
    });
    res.json({ ...state, cancelled });
  });
  app.post('/api/projects/open-file', async (_req, res) => {
    if (!options.chooseProjectFile)
      throw Error('Project file selection is available in the desktop app.');
    let file: string | undefined;
    const state = await switchProject(async () => {
      file = await options.chooseProjectFile!();
      if (file) await store.openProjectFile(file, rememberProject);
    });
    res.json({ ...state, cancelled: !file, openedFile: file ? path.basename(file) : null });
  });
  app.get('/api/state', (_req, res) => res.json(store.state()));
  app.get('/api/connection', (_req, res) =>
    res.json({ endpoint: store.state().mcp.endpoint, token, approvedRoots })
  );
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = () => res.write(`data: ${JSON.stringify(store.state())}\n\n`);
    const sendJob = (job: Job) => res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`);
    send();
    store.on('change', send);
    store.on('job', sendJob);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20000);
    req.on('close', () => {
      clearInterval(heartbeat);
      store.off('change', send);
      store.off('job', sendJob);
    });
  });
  app.post('/api/operation', (req, res) =>
    res.json(store.operate(operationSchema.parse(req.body)))
  );
  app.post('/api/undo', (_req, res) => res.json(store.undo()));
  app.post('/api/redo', (_req, res) => res.json(store.redo()));
  app.post('/api/audio/analyze', (_req, res) => res.status(202).json(queue.analyzeAudio()));
  app.post('/api/audio/match', (req, res) => {
    const { jobId, clipId, target } = z
      .object({
        jobId: z.string(),
        clipId: z.string(),
        target: z.number().finite().min(-36).max(-5),
      })
      .parse(req.body);
    res.json(queue.matchAudio(jobId, clipId, target));
  });
  app.post('/api/project/new', (_req, res) => res.json(store.newProject()));
  app.post('/api/project/open', async (req, res) =>
    res.json(
      await switchProject(async () => {
        store.load(req.body);
      })
    )
  );
  app.get('/api/project/save', (_req, res) => {
    store.persist();
    res
      .set(
        'Content-Disposition',
        `attachment; filename="${store.project.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.ocut"`
      )
      .json(store.project);
  });
  app.post('/api/recovery/dismiss', (_req, res) => {
    store.recovered = false;
    store.broadcast();
    res.json({ ok: true });
  });
  app.post('/api/media/import', upload.array('files', 20), (req, res) => {
    const files = req.files as Express.Multer.File[];
    if (!files?.length) {
      res.status(400).json({ error: 'Choose at least one media file.' });
      return;
    }
    let placement: ImportPlacement | undefined;
    try {
      if (req.body.placement !== undefined) {
        placement = importPlacementSchema.parse(JSON.parse(req.body.placement));
        const track = store.project.tracks.find((t) => t.id === placement!.trackId);
        if (!track || track.locked || track.kind === 'title')
          throw Error('Drop media onto an unlocked video or audio track.');
      }
    } catch (err) {
      for (const file of files) fs.rmSync(file.path, { force: true });
      throw err;
    }
    let nextStart = placement?.start ?? 0;
    const jobs = files.map((f) =>
      queue.import(
        f.path,
        Buffer.from(f.originalname, 'latin1').toString('utf8'),
        true,
        (media) => {
          if (placement) {
            store.operate({
              type: 'addClip',
              mediaId: media.id,
              trackId: placement.trackId,
              start: nextStart,
            });
            nextStart += media.kind === 'image' ? 5 : media.duration;
          }
        }
      )
    );
    res.status(202).json(jobs);
  });
  app.get('/api/media/picker', (_req, res) => res.json({ canChoose: !!options.chooseMediaFiles }));
  app.post('/api/media/picker', async (_req, res) => {
    if (!options.chooseMediaFiles) throw Error('Media selection is available in the desktop app.');
    if (choosingDirectory) throw Error('A file picker is already open.');
    choosingDirectory = true;
    try {
      const files = await options.chooseMediaFiles();
      res.status(202).json(files.map((file) => queue.import(file, path.basename(file))));
    } finally {
      choosingDirectory = false;
    }
  });
  app.post('/api/media/:id/prepare', (req, res) =>
    res.status(202).json(queue.prepare(req.params.id))
  );
  app.post('/api/media/cleanup', (_req, res) => {
    if (store.jobs.some((j) => ['queued', 'running'].includes(j.status)))
      throw Error('Wait for active media jobs to finish before cleaning unused media.');
    res.json({ ...store.cleanUnusedMedia(), state: store.state() });
  });
  app.post('/api/analyze/silence', async (req, res) => {
    const { clipId, noiseDb, minDuration } = z
      .object({
        clipId: z.string(),
        noiseDb: z.number().finite().min(-80).max(-5).optional(),
        minDuration: z.number().finite().min(0.1).max(30).optional(),
      })
      .parse(req.body);
    const spans = await detectClipSilence(store.project, clipId, { noiseDb, minDuration });
    res.json({ clipId, spans });
  });
  app.post('/api/analyze/scenes', async (req, res) => {
    const { clipId, threshold } = z
      .object({
        clipId: z.string(),
        threshold: z.number().finite().min(2).max(80).optional(),
      })
      .parse(req.body);
    const cuts = await detectClipScenes(store.project, clipId, threshold);
    res.json({ clipId, cuts });
  });
  app.get('/api/frame', async (req, res) => {
    const time = Math.max(0, Number(req.query.time ?? 0) || 0);
    const width = Math.max(160, Math.min(1280, Number(req.query.width ?? 640) || 640));
    res.json(await extractFrameAt(store.project, time, width));
  });
  app.get('/api/chapters', (_req, res) => {
    res.json({ chapters: markersToChapters(store.project.markers ?? []) });
  });
  app.post('/api/processing', async (req, res) => {
    const settings = z
      .object({ mode: z.enum(['auto', 'cpu']), device: z.number().int().min(0).max(31) })
      .parse(req.body);
    if (choosingDirectory || store.jobs.some((j) => ['queued', 'running'].includes(j.status)))
      throw Error('Wait for media jobs to finish before changing processing settings.');
    choosingDirectory = true;
    try {
      await configureAcceleration(settings.mode, settings.device, run, ffmpeg, tempDir);
      store.broadcast();
      res.json(store.state());
    } finally {
      choosingDirectory = false;
    }
  });
  const exportDestinations = new Map<string, string>();
  let choosingExport = false;
  app.get('/api/export/location', (_req, res) =>
    res.json({ canChoose: !!options.chooseExportFile })
  );
  app.post('/api/export/location', async (req, res) => {
    if (!options.chooseExportFile)
      throw Error('Save location selection is available in the desktop app.');
    if (choosingExport) throw Error('A save dialog is already open.');
    choosingExport = true;
    try {
      const presetId = z
        .enum(['mp4', 'hevc', 'webm', 'mov', 'wav'])
        .parse(req.body.preset ?? 'mp4');
      const extension = exportPresets[presetId].extension;
      const file = await options.chooseExportFile(
        `${store.project.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80)}.${extension}`,
        extension
      );
      if (!file) return void res.json({ destination: null });
      const id = randomBytes(24).toString('hex');
      exportDestinations.clear();
      exportDestinations.set(id, file);
      res.json({ destination: { id, path: file } });
    } finally {
      choosingExport = false;
    }
  });
  app.post('/api/export', (req, res) => {
    const exportOptions = exportSchema.parse(req.body);
    const destinationId = req.body.destinationId;
    const destination =
      destinationId === undefined ? undefined : exportDestinations.get(destinationId);
    if (destinationId !== undefined && !destination)
      throw Error('Choose the export location again.');
    const extension = exportPresets[exportOptions.preset ?? 'mp4'].extension;
    if (destination && path.extname(destination).toLowerCase() !== '.' + extension)
      throw Error('Choose a save location for the selected format.');
    const snapshot = structuredClone(store.project);
    const job = queue.enqueue(
      'export',
      `${snapshot.name}.${extension}`,
      async (signal, progress, report) => {
        if (destination) {
          const check = path.join(
            path.dirname(destination),
            '.opencutstudio-check-' + randomBytes(12).toString('hex')
          );
          try {
            const handle = await fs.promises.open(check, 'wx');
            await handle.close();
          } finally {
            await fs.promises.rm(check, { force: true });
          }
        }
        const file = await exportProject(snapshot, exportOptions, signal, progress, report);
        if (destination) {
          const staging = path.join(
            path.dirname(destination),
            `.opencutstudio-${randomBytes(12).toString('hex')}.${extension}`
          );
          try {
            await fs.promises.copyFile(
              path.join(exportDir, file),
              staging,
              fs.constants.COPYFILE_EXCL
            );
            if (signal.aborted) throw Error('Cancelled');
            await fs.promises.rename(staging, destination);
          } finally {
            await fs.promises.rm(staging, { force: true });
          }
        }
        return file;
      }
    );
    if (destination) job.savedTo = destination;
    if (destinationId !== undefined) exportDestinations.delete(destinationId);
    res.status(202).json(job);
  });
  app.post('/api/jobs/:id/cancel', (req, res) => {
    queue.cancel(req.params.id);
    res.json({ ok: true });
  });
  app.use('/media', (req, res, next) =>
    express.static(mediaDir, { dotfiles: 'deny', maxAge: '1d', fallthrough: false })(req, res, next)
  );
  app.get('/exports/:name', (req, res) => {
    if (!/^[a-zA-Z0-9_.-]+\.(mp4|webm|mov|wav)$/.test(req.params.name)) {
      res.status(400).json({ error: 'Invalid filename.' });
      return;
    }
    res.download(path.join(exportDir, req.params.name));
  });
  app.use(
    ['/api/recording', '/api/photos', '/api/audio/edit', '/api/audio/preview'],
    (req, res, next) => {
      if (req.headers.authorization !== 'Bearer ' + token)
        return void res.status(401).json({ error: 'A valid editor connection token is required.' });
      next();
    }
  );
  app.post('/api/recording/start', async (req, res) => res.json(await recorder.start(req.body)));
  app.post('/api/recording/stop', async (req, res) =>
    res.json(await recorder.stop(z.string().uuid().parse(req.body.id)))
  );
  app.post('/api/photos/screenshot', async (req, res) =>
    res.json(await photos.screenshot(req.body))
  );
  app.post('/api/photos/preview', async (req, res) => res.json(await photos.preview(req.body)));
  app.post('/api/photos/edit', async (req, res) => res.json(await photos.edit(req.body)));
  app.post('/api/audio/edit', (req, res) => res.json(editAudio(store, queue, req.body)));
  app.post('/api/audio/preview', async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    res.type('audio/wav').send(await previewAudio(store, req.body, signal));
  });
  installMcp(app, store, queue, token, library, recorder, photos);
  app.use(express.static(staticDir));
  app.get('/{*path}', (req, res) => {
    if (req.path.startsWith('/api/')) res.status(404).json({ error: 'Unknown API endpoint.' });
    else if (fs.existsSync(path.join(staticDir, 'index.html')))
      res.sendFile(path.join(staticDir, 'index.html'));
    else res.status(200).send('Editor development server: http://127.0.0.1:5173');
  });
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err.message);
    if (!res.headersSent)
      res.status(err.status ?? 400).json({ error: err.message ?? 'The action failed.' });
  });
  try {
    await run(ffmpeg, ['-version']);
    await run(ffprobe, ['-version']);
    store.ffmpegAvailable = true;
    await recorder.detectMicrophone();
    await initializeAcceleration(run, ffmpeg, tempDir);
    acceleration.desktop = options.desktopGraphics;
  } catch {
    console.warn('FFmpeg is unavailable. Install it to import and export media.');
  }
  try {
    await seedDemo(store, options.demoDir);
  } catch (err) {
    console.error('Sample project setup failed:', err);
  }
  queue.recover();
  const listener = app.listen(port, '127.0.0.1');
  // Large local uploads can take longer than Node's default five-minute request timeout.
  // Keep the headers timeout while allowing the streamed request body to finish.
  listener.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    listener.once('listening', resolve);
    listener.once('error', reject);
  }).catch((error) => {
    store.persist(true);
    throw error;
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('No backend address was assigned.');
  port = address.port;
  store.port = port;
  const url = `http://127.0.0.1:${port}`;
  console.log(`OpenCutStudio backend ready at ${url} • MCP: /mcp`);
  let closing: Promise<void> | undefined;
  return {
    url,
    close() {
      return (closing ??= (async () => {
        const closed = new Promise<void>((resolve, reject) =>
          listener.close((error) => (error ? reject(error) : resolve()))
        );
        // SSE and media streams must not keep desktop shutdown waiting indefinitely.
        listener.closeAllConnections();
        await photos.shutdown();
        await recorder.shutdown();
        await queue.shutdown();
        await relocating?.catch(() => {});
        store.persist(true);
        await closed;
      })());
    },
  };
}
