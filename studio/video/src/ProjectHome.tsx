import { useState, type ReactNode } from 'react';
import {
  ArrowDownUp,
  ChevronDown,
  Clapperboard,
  FolderOpen,
  Home,
  LayoutGrid,
  LoaderCircle,
  Plus,
  Search,
  Upload,
  X,
} from 'lucide-react';

export type ProjectCard = {
  id: string;
  name: string;
  directory: string;
  updatedAt: string;
  available: boolean;
  projectId?: string;
  duration?: number;
  clipCount?: number;
  mediaCount?: number;
  thumbnail?: string;
};
const durationLabel = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

export default function ProjectHome({
  projects,
  activeDirectory,
  busy,
  blocked,
  canChooseFolder,
  onOpen,
  onOpenFolder,
  onOpenFile,
  onResume,
  createForm,
  assistantConnected,
}: {
  projects: ProjectCard[] | null;
  activeDirectory: string;
  busy: boolean;
  blocked: boolean;
  canChooseFolder: boolean;
  onOpen: (id: string) => void;
  onOpenFolder: () => void;
  onOpenFile: () => void;
  onResume: () => void;
  createForm: ReactNode;
  assistantConnected: boolean;
}) {
  const [tab, setTab] = useState<'home' | 'projects'>('home');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('recent');
  const [importMenu, setImportMenu] = useState(false);
  const [creating, setCreating] = useState(false);
  const visible = projects
    ?.filter((p) => `${p.name} ${p.directory}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name)
        : sort === 'oldest'
          ? a.updatedAt.localeCompare(b.updatedAt)
          : b.updatedAt.localeCompare(a.updatedAt)
    );
  return (
    <div
      className="project-home"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy && (creating || importMenu)) {
          e.stopPropagation();
          setCreating(false);
          setImportMenu(false);
        }
      }}
    >
      <nav className="home-sidebar" aria-label="Library navigation">
        <button
          className={tab === 'home' ? 'selected' : ''}
          aria-current={tab === 'home' ? 'page' : undefined}
          onClick={() => setTab('home')}
        >
          <Home size={19} /> Home
        </button>
        <button
          className={tab === 'projects' ? 'selected' : ''}
          aria-current={tab === 'projects' ? 'page' : undefined}
          onClick={() => setTab('projects')}
        >
          <LayoutGrid size={19} /> Projects
        </button>
      </nav>
      <main className="home-content">
        <header className="home-toolbar">
          <div>
            <h2 id="modal-title">{tab === 'home' ? 'Your videos' : 'Your projects'}</h2>
            <span className="home-count">
              {projects
                ? `${projects.length} ${projects.length === 1 ? 'project' : 'projects'}`
                : 'Loading your library'}
            </span>
          </div>
          <div className="home-actions">
            <label className="home-search">
              <Search size={16} />
              <input
                aria-label="Search projects"
                placeholder="Search videos"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <label className="home-sort">
              <ArrowDownUp size={15} />
              <select
                aria-label="Sort projects"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="recent">Recently edited</option>
                <option value="oldest">Oldest first</option>
                <option value="name">Name A–Z</option>
              </select>
            </label>
            <div className="home-import-wrap">
              <button
                className="home-button"
                aria-expanded={importMenu}
                onClick={() => setImportMenu((v) => !v)}
                disabled={busy || blocked}
              >
                <Upload size={16} /> Import <ChevronDown size={14} />
              </button>
              {importMenu && (
                <>
                  <button
                    className="home-menu-dismiss"
                    aria-label="Dismiss import menu"
                    onClick={() => setImportMenu(false)}
                  />
                  <div className="home-import-menu">
                    <button
                      onClick={() => {
                        setImportMenu(false);
                        onOpenFile();
                      }}
                    >
                      <Clapperboard size={16} /> Open saved project file…
                    </button>
                    {canChooseFolder && (
                      <button
                        onClick={() => {
                          setImportMenu(false);
                          onOpenFolder();
                        }}
                      >
                        <FolderOpen size={16} /> Open another project folder…
                      </button>
                    )}
                    <p>
                      Saved files open their saved cuts. Project folders open their latest autosave.
                    </p>
                  </div>
                </>
              )}
            </div>
            <button
              className="home-button home-primary"
              onClick={() => setCreating(true)}
              disabled={busy || blocked}
            >
              <Plus size={17} /> New project
            </button>
          </div>
        </header>
        {tab === 'projects' && (
          <p className="home-project-note">
            Keep each video in its own project. Your media, timeline, and edit history stay
            together.
          </p>
        )}
        {blocked && (
          <p className="home-notice" role="status">
            An import or export is in progress. You can open another project when it finishes.
          </p>
        )}
        <div className="home-grid" aria-label="Your projects">
          {visible?.map((project) => {
            const active = project.directory === activeDirectory;
            return (
              <button
                key={project.id}
                className="recent-project home-project-card"
                disabled={busy || blocked || !project.available}
                onClick={() => onOpen(project.id)}
                title={project.directory}
                aria-label={`Open ${project.name}`}
              >
                <div className="home-project-preview">
                  <Clapperboard className="home-placeholder" size={30} strokeWidth={1.3} />
                  {project.thumbnail && (
                    <img
                      src={project.thumbnail}
                      alt=""
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                    />
                  )}
                  {active && (
                    <span className="home-project-badge">
                      {assistantConnected ? 'Assistant connected' : 'Open in editor'}
                    </span>
                  )}
                  {!!project.duration && (
                    <span className="home-duration">{durationLabel(project.duration)}</span>
                  )}
                </div>
                <div className="home-project-details">
                  <strong>{project.name}</strong>
                  <span>
                    {project.available
                      ? project.updatedAt
                        ? `Edited ${new Date(project.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
                        : 'Ready to edit'
                      : 'Drive unavailable'}
                  </span>
                  {tab === 'projects' && (
                    <small>
                      {project.clipCount ?? 0} clips · {project.mediaCount ?? 0} media files
                    </small>
                  )}
                </div>
              </button>
            );
          })}
        </div>
        {!projects && (
          <div className="home-empty">
            <LoaderCircle className="spin" size={24} />
            <h3>Loading projects…</h3>
          </div>
        )}
        {projects && !visible?.length && (
          <div className="home-empty">
            <Clapperboard size={32} strokeWidth={1.3} />
            <h3>{search ? 'No matching projects' : 'Your next video starts here'}</h3>
            <p>
              {search
                ? 'Try another name or clear your search.'
                : 'Create a project or open an existing one to start editing.'}
            </p>
            {search && (
              <button className="home-button" onClick={() => setSearch('')}>
                Clear search
              </button>
            )}
          </div>
        )}
        <button className="home-resume" onClick={onResume} disabled={busy}>
          Return to editor
        </button>
      </main>
      {creating && (
        <div className="home-create-backdrop">
          <section className="home-create-panel" aria-label="Create a project">
            <button
              className="home-create-close"
              aria-label="Close new project form"
              disabled={busy}
              onClick={() => setCreating(false)}
            >
              <X size={19} />
            </button>
            {createForm}
          </section>
        </div>
      )}
    </div>
  );
}
