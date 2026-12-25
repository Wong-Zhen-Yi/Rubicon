import fs from 'node:fs';
import path from 'node:path';
import {
  applyOperation,
  emptyProject,
  projectSchema,
  projectDuration,
  validateProject,
  type Operation,
  type Project,
} from '../shared/model.js';

export type RecentProject = {
  id: string;
  directory: string;
  name: string;
  updatedAt: string;
  available: boolean;
  projectId?: string;
  duration?: number;
  clipCount?: number;
  mediaCount?: number;
  thumbnail?: string;
};

export class ProjectLibrary {
  private entries: { id: string; directory: string }[] = [];
  constructor(private file: string) {
    if (fs.existsSync(file)) {
      const entries: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        !Array.isArray(entries) ||
        entries.some(
          (entry) =>
            typeof entry?.id !== 'string' ||
            typeof entry?.directory !== 'string' ||
            !path.isAbsolute(entry.directory)
        )
      )
        throw Error('The recent projects list is invalid.');
      this.entries = entries;
    }
  }
  remember(directory: string) {
    directory = fs.realpathSync.native(directory);
    const existing = this.entries.find((entry) => path.relative(entry.directory, directory) === '');
    const entry = existing ?? { id: crypto.randomUUID(), directory };
    const next = [entry, ...this.entries.filter((item) => item !== existing)];
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(next));
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.entries = next;
    return entry;
  }
  directory(id: string) {
    const entry = this.entries.find((entry) => entry.id === id);
    if (!entry) throw Error('That project is not in the recent projects list.');
    return entry.directory;
  }
  list(): RecentProject[] {
    return this.entries.map((entry) => {
      try {
        const saved = JSON.parse(
          fs.readFileSync(path.join(entry.directory, 'autosave.json'), 'utf8')
        );
        const project = projectSchema.parse(saved.project);
        return {
          ...entry,
          name: project.name,
          updatedAt: project.updatedAt,
          available: true,
          projectId: project.id,
          duration: projectDuration(project),
          clipCount: project.clips.length,
          mediaCount: project.media.length,
          thumbnail: this.thumbnail(entry.id, project)
            ? `/api/projects/${entry.id}/thumbnail?revision=${project.revision}`
            : undefined,
        };
      } catch {
        return { ...entry, name: path.basename(entry.directory), updatedAt: '', available: false };
      }
    });
  }
  read(id: string): { project: Project; undo: Project[]; redo: Project[]; cleanExit: boolean } {
    const saved = JSON.parse(
      fs.readFileSync(path.join(this.directory(id), 'autosave.json'), 'utf8')
    );
    return {
      project: validateProject(projectSchema.parse(saved.project)),
      undo: (saved.undo ?? []).map((p: unknown) => validateProject(projectSchema.parse(p))),
      redo: (saved.redo ?? []).map((p: unknown) => validateProject(projectSchema.parse(p))),
      cleanExit: !!saved.cleanExit,
    };
  }
  thumbnail(id: string, project = this.read(id).project) {
    const first =
      project.media.find(
        (m) => m.id === project.clips.find((c) => c.kind === 'video' || c.kind === 'image')?.mediaId
      ) ?? project.media.find((m) => m.thumbnail || m.kind === 'image');
    const filename = first?.thumbnail ?? (first?.kind === 'image' ? first.file : undefined);
    if (!filename) return undefined;
    const root = fs.realpathSync(path.join(this.directory(id), 'media'));
    const file = path.join(root, filename);
    if (!fs.existsSync(file)) return undefined;
    const real = fs.realpathSync(file);
    const relative = path.relative(root, real);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return undefined;
    return real;
  }
  edit(id: string, operation: Operation, expectedRevision: number) {
    const directory = this.directory(id);
    const saved = this.read(id);
    if (saved.project.revision !== expectedRevision)
      throw Error('This project changed. Read its context again before editing.');
    const next = applyOperation(saved.project, operation);
    next.revision = saved.project.revision + 1;
    next.updatedAt = new Date().toISOString();
    const file = path.join(directory, 'autosave.json');
    fs.writeFileSync(
      `${file}.tmp`,
      JSON.stringify({
        ...saved,
        project: next,
        undo: [...(saved.undo ?? []), saved.project].slice(-30),
        redo: [],
      })
    );
    fs.renameSync(`${file}.tmp`, file);
    return { project: next, projectDirectory: directory };
  }
  async create(parent: string, name: string) {
    name = name.trim();
    if (
      !name ||
      name.length > 80 ||
      /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
      /[. ]$/.test(name) ||
      name === '.' ||
      name === '..' ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
    )
      throw Error('Use a project name of 1–80 characters without special filename characters.');
    const root = await fs.promises.realpath(parent);
    const directory = path.join(root, name);
    // Exclusive creation protects any existing folder, including another project.
    try {
      await fs.promises.mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw Error('A folder with that name already exists. Choose another project name.');
      throw error;
    }
    const project = emptyProject();
    project.name = name;
    for (const folder of ['media', 'exports', 'temp'])
      await fs.promises.mkdir(path.join(directory, folder));
    await fs.promises.writeFile(path.join(directory, 'catalog.json'), '[]');
    await fs.promises.writeFile(path.join(directory, 'demo-initialized'), '1');
    await fs.promises.writeFile(
      path.join(directory, 'autosave.json'),
      JSON.stringify({
        project,
        undo: [],
        redo: [],
        cleanExit: true,
      })
    );
    return directory;
  }
}
