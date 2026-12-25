import { recordingActive } from '../shared/recording.js';
import fs from 'node:fs';
import { acceleration } from './acceleration.js';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  applyOperation,
  emptyProject,
  projectSchema,
  mediaSchema,
  validateProject,
  type Project,
  type Operation,
  type Media,
  type Job,
  type EditorState,
} from '../shared/model.js';

export let dataDir = path.resolve(process.env.VIDEO_EDITOR_DATA_DIR ?? '.data');
fs.mkdirSync(dataDir, { recursive: true });
dataDir = fs.realpathSync.native(dataDir);
export let mediaDir = path.join(dataDir, 'media');
export let exportDir = path.join(dataDir, 'exports');
export let tempDir = path.join(dataDir, 'temp');
for (const d of [dataDir, mediaDir, exportDir, tempDir]) fs.mkdirSync(d, { recursive: true });
let autosave = path.join(dataDir, 'autosave.json');
let catalogFile = path.join(dataDir, 'catalog.json');
const clone = <T>(v: T): T => structuredClone(v);
function atomic(file: string, value: unknown) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
  fs.renameSync(`${file}.tmp`, file);
}

export class EditorStore extends EventEmitter {
  private resolveMedia(project: Project, catalog: Media[], directory: string) {
    project.media = project.media.map((m) => {
      const canonical = catalog.find((a) => a.id === m.id);
      if (!canonical || !fs.existsSync(path.join(directory, 'media', canonical.file)))
        throw Error(
          `Missing local media: ${m.name}. Open the project folder containing this recording before importing its saved project file.`
        );
      return canonical;
    });
    return validateProject(project);
  }
  async openProjectFile(file: string, remember: (directory: string) => Promise<void>) {
    const project = validateProject(
      projectSchema.parse(JSON.parse(await fs.promises.readFile(file, 'utf8')))
    );
    // A saved timeline beside a workspace belongs to that workspace, not the active library.
    const directory = path.dirname(file);
    if (
      fs.existsSync(path.join(directory, 'autosave.json')) &&
      fs.existsSync(path.join(directory, 'catalog.json'))
    )
      return this.openDirectory(directory, remember, project);
    // Downloads saved elsewhere can still use the active workspace's media.
    return this.load(project);
  }
  async openDirectory(
    directory: string,
    remember: (directory: string) => Promise<void>,
    selectedProject?: Project
  ) {
    const target = await fs.promises.realpath(directory);
    if (target === (await fs.promises.realpath(dataDir))) {
      if (selectedProject) {
        this.resolveMedia(selectedProject, this.catalog, target);
        await remember(target);
        return this.load(selectedProject);
      }
      await remember(target);
      return this.state();
    }
    // Validate the entire destination before changing the active workspace.
    const saved = JSON.parse(
      await fs.promises.readFile(path.join(target, 'autosave.json'), 'utf8')
    );
    const autosavedProject = validateProject(projectSchema.parse(saved.project));
    const project = selectedProject ?? autosavedProject;
    const undo = (saved.undo ?? []).map((p: unknown) => validateProject(projectSchema.parse(p)));
    const redo = (saved.redo ?? []).map((p: unknown) => validateProject(projectSchema.parse(p)));
    const catalog = JSON.parse(
      await fs.promises.readFile(path.join(target, 'catalog.json'), 'utf8')
    ) as unknown;
    if (!Array.isArray(catalog)) throw Error('The project media catalog is invalid.');
    const media = catalog.map((m) => mediaSchema.parse(m));
    this.resolveMedia(project, media, target);
    if (selectedProject) {
      undo.push(autosavedProject);
      redo.length = 0;
      project.revision = Math.max(project.revision, autosavedProject.revision) + 1;
      project.updatedAt = new Date().toISOString();
      this.preserveAutosave(target);
    }
    for (const folder of ['media', 'exports', 'temp'])
      await fs.promises.mkdir(path.join(target, folder), { recursive: true });
    this.persist(true);
    await remember(target);
    dataDir = target;
    mediaDir = path.join(target, 'media');
    exportDir = path.join(target, 'exports');
    tempDir = path.join(target, 'temp');
    autosave = path.join(target, 'autosave.json');
    catalogFile = path.join(target, 'catalog.json');
    this.project = project;
    this.undoStack = undo;
    this.redoStack = redo;
    this.catalog = media;
    this.jobs = [];
    this.recovered = !saved.cleanExit;
    this.persist();
    this.broadcast();
    return this.state();
  }
  async relocate(directory: string, remember: (directory: string) => Promise<void>) {
    const target = await fs.promises.realpath(directory);
    const source = await fs.promises.realpath(dataDir);
    if (target === source) return;
    const relative = path.relative(source, target);
    if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
      throw Error('Choose a folder outside the current project folder.');
    if ((await fs.promises.readdir(target)).length)
      throw Error('Choose an empty folder to avoid overwriting existing files.');
    this.persist();
    // Keep the original workspace intact if copying or saving the preference fails.
    for (const entry of await fs.promises.readdir(source)) {
      await fs.promises.cp(path.join(source, entry), path.join(target, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    }
    await remember(target);
    dataDir = target;
    mediaDir = path.join(target, 'media');
    exportDir = path.join(target, 'exports');
    tempDir = path.join(target, 'temp');
    autosave = path.join(target, 'autosave.json');
    catalogFile = path.join(target, 'catalog.json');
    this.broadcast();
  }
  port = Number(process.env.PORT ?? 4318);
  project: Project = emptyProject();
  undoStack: Project[] = [];
  redoStack: Project[] = [];
  catalog: Media[] = [];
  jobs: Job[] = [];
  recovered = false;
  savingPhoto = false;
  recording?: EditorState['recording'];
  ffmpegAvailable = false;
  savedAt = '';
  lastClient?: string;
  lastConnection = 0;
  constructor() {
    super();
    if (fs.existsSync(catalogFile)) this.catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    if (fs.existsSync(autosave)) {
      try {
        const saved = JSON.parse(fs.readFileSync(autosave, 'utf8'));
        this.project = validateProject(projectSchema.parse(saved.project));
        this.undoStack = (saved.undo ?? []).map((p: unknown) =>
          validateProject(projectSchema.parse(p))
        );
        this.redoStack = (saved.redo ?? []).map((p: unknown) =>
          validateProject(projectSchema.parse(p))
        );
        this.recovered = !saved.cleanExit;
        this.savedAt = this.project.updatedAt;
      } catch (err) {
        fs.copyFileSync(autosave, path.join(dataDir, `recovery-${Date.now()}.json`));
        console.error('Autosave could not be loaded; preserved a recovery copy.', err);
      }
    }
    this.project.media = this.project.media.map((m) =>
      clone(this.catalog.find((a) => a.id === m.id) ?? m)
    );
    this.persist(false);
    if (!fs.existsSync(catalogFile)) atomic(catalogFile, this.catalog);
  }
  state(): EditorState {
    this.project.media = this.project.media.map((m) =>
      structuredClone(this.catalog.find((a) => a.id === m.id) ?? m)
    );
    return {
      project: this.project,
      projectDirectory: dataDir,
      canUndo: !!this.undoStack.length,
      canRedo: !!this.redoStack.length,
      jobs: this.jobs,
      recovered: this.recovered,
      recording: this.recording,
      ffmpegAvailable: this.ffmpegAvailable,
      acceleration,
      savedAt: this.savedAt,
      mcp: {
        endpoint: `http://127.0.0.1:${this.port}/mcp`,
        connected: Date.now() - this.lastConnection < 120000,
        lastClient: this.lastClient,
      },
    };
  }
  persist(cleanExit = false) {
    atomic(autosave, {
      project: this.project,
      undo: this.undoStack.slice(-30),
      redo: this.redoStack.slice(-30),
      cleanExit,
    });
    this.savedAt = this.project.updatedAt;
  }
  private preserveAutosave(directory = dataDir) {
    fs.copyFileSync(
      path.join(directory, 'autosave.json'),
      path.join(directory, `recovery-before-open-${crypto.randomUUID()}.json`),
      fs.constants.COPYFILE_EXCL
    );
  }
  broadcast() {
    this.emit('change', this.state());
  }
  commit(next: Project, history = true) {
    if (next.id !== this.project.id && this.savingPhoto)
      throw Error('Wait for the photo to finish saving.');
    if (next.id !== this.project.id && recordingActive(this.recording))
      throw Error('Stop recording before switching projects.');
    next.media = next.media.map((m) => clone(this.catalog.find((a) => a.id === m.id) ?? m));
    validateProject(next);
    const previousUndo = [...this.undoStack],
      previousRedo = [...this.redoStack];
    if (history) {
      this.undoStack.push(clone(this.project));
      this.undoStack = this.undoStack.slice(-60);
      this.redoStack = [];
    }
    next.revision = this.project.revision + 1;
    next.updatedAt = new Date().toISOString();
    const previous = this.project;
    this.project = next;
    try {
      this.persist();
    } catch (err) {
      this.project = previous;
      this.undoStack = previousUndo;
      this.redoStack = previousRedo;
      throw err;
    }
    this.broadcast();
    return this.state();
  }
  operate(op: Operation) {
    if (op.type === 'select' || op.type === 'selectMany') {
      this.project = applyOperation(this.project, op);
      this.broadcast();
      return this.state();
    }
    return this.commit(applyOperation(this.project, op));
  }
  undo() {
    const p = this.undoStack.pop();
    if (!p) throw Error('Nothing to undo.');
    this.redoStack.push(clone(this.project));
    try {
      return this.commit(p, false);
    } catch (err) {
      this.redoStack.pop();
      this.undoStack.push(p);
      throw err;
    }
  }
  redo() {
    const p = this.redoStack.pop();
    if (!p) throw Error('Nothing to redo.');
    this.undoStack.push(clone(this.project));
    try {
      return this.commit(p, false);
    } catch (err) {
      this.undoStack.pop();
      this.redoStack.push(p);
      throw err;
    }
  }
  addMedia(media: Media, projectId: string) {
    this.catalog.push(media);
    atomic(catalogFile, this.catalog);
    if (this.project.id !== projectId)
      throw Error('The project changed during import. Import again in the current project.');
    const next = clone(this.project);
    next.media.push(media);
    this.commit(next);
  }
  updateMedia(media: Media) {
    const index = this.catalog.findIndex((m) => m.id === media.id);
    if (index < 0) throw Error('Media no longer exists.');
    this.catalog[index] = clone(media);
    atomic(catalogFile, this.catalog);
    this.project.media = this.project.media.map((m) => (m.id === media.id ? clone(media) : m));
    this.persist();
    this.broadcast();
  }
  load(raw: unknown) {
    const p = this.resolveMedia(projectSchema.parse(raw), this.catalog, dataDir);
    this.preserveAutosave();
    return this.commit(p);
  }
  newProject() {
    return this.commit(emptyProject());
  }
  cleanUnusedMedia() {
    const referenced = new Set<string>();
    const collect = (p: Project) => {
      for (const c of p.clips) {
        if (c.mediaId) referenced.add(c.mediaId);
        if (c.textStyle?.patternMediaId) referenced.add(c.textStyle.patternMediaId);
        if (c.textStyle?.maskMediaId) referenced.add(c.textStyle.maskMediaId);
      }
      for (const e of p.transitions ?? []) {
        if (e.maskMediaId) referenced.add(e.maskMediaId);
      }
    };
    collect(this.project);
    for (const hist of [...this.undoStack, ...this.redoStack]) collect(hist);
    const unused = this.project.media.filter((m) => !referenced.has(m.id));
    if (!unused.length) return { removed: 0, freedBytes: 0 };
    const unusedIds = new Set(unused.map((m) => m.id));
    let freedBytes = 0;
    for (const m of unused) {
      const files = [m.file, m.thumbnail, m.proxy, m.waveformDetail?.file].filter(
        Boolean
      ) as string[];
      for (const file of files) {
        const full = path.join(mediaDir, file);
        try {
          freedBytes += fs.statSync(full).size;
          fs.rmSync(full, { force: true });
        } catch {
          /* Already removed */
        }
      }
    }
    this.catalog = this.catalog.filter((m) => !unusedIds.has(m.id));
    atomic(catalogFile, this.catalog);
    const next = clone(this.project);
    next.media = next.media.filter((m) => !unusedIds.has(m.id));
    this.commit(next, false);
    return { removed: unused.length, freedBytes };
  }
  jobChanged(job?: Job, progressOnly = false) {
    if (progressOnly && job) this.emit('job', job);
    else this.broadcast();
  }
}
