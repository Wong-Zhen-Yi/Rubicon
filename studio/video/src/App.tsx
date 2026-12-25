import {
  exportPresets,
  exportSettings,
  exportDefaults,
  type ExportPreset,
  type ExportOptions,
} from '../shared/export';
import type { ProcessingStatus } from '../shared/model';
const processingLabel = (s: ProcessingStatus) =>
  `Decode: ${s.decoding === 'nvidia' ? 'NVIDIA' : 'CPU'} · Filters: ${s.filtering === 'nvidia' ? 'CUDA + CPU effects' : 'CPU'} · Encode: ${s.encoding === 'nvidia' ? 'NVENC' : 'CPU'}`;
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  AudioLines,
  Check,
  CheckCheck,
  Camera,
  Pencil,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clapperboard,
  Copy,
  Download,
  Ellipsis,
  Expand,
  Minimize2,
  Film,
  FolderOpen,
  HardDrive,
  Image,
  Keyboard,
  LayoutPanelLeft,
  ListVideo,
  LoaderCircle,
  Maximize2,
  Mic,
  Music2,
  PanelLeftClose,
  PanelRightOpen,
  Pause,
  Play,
  Plus,
  Search,
  Settings2,
  SkipBack,
  SkipForward,
  Sparkles,
  Type,
  Upload,
  Volume2,
  VolumeX,
  WandSparkles,
  X,
} from 'lucide-react';
import {
  type EditorState,
  type Media,
  type Operation,
  type Clip,
  type ImportPlacement,
  projectDuration,
  timecode,
  editingClip,
  canSplitClip,
  selectedClipIds,
  markersToChapters,
} from '../shared/model';
import { recordingActive } from '../shared/recording';
import { PhotoEditor, ScreenshotDialog, photoAction } from './PhotoEditor';
import type { Screenshot } from '../shared/photo';
import { AudioEditor } from './AudioEditor';
import { RecordingButton, RecordingDialog } from './Recording';
import { request, edit, mediaUrl } from './api';
import Preview from './Preview';
import TransitionControls from './TransitionControls';
import FontImport from './FontImport';
import { parseCaptions, captionsToSrt } from '../shared/captions';
import Timeline from './Timeline';
import { Waveform } from './Waveform';
import Inspector from './Inspector';
import AudioLevels from './AudioLevels';
import AudioMeter from './AudioMeter';
import { resumeAudio } from './audio';
import { stepPlayback } from './playback';
import { aspectRatios, ratioForDimensions, type AspectRatio } from '../shared/aspect-ratio';
import ProjectHome, { type ProjectCard } from './ProjectHome';

type Modal =
  | 'screenshot'
  | 'photo'
  | 'recording'
  | 'microphone'
  | 'audioEdit'
  | 'export'
  | 'connection'
  | 'shortcuts'
  | 'jobs'
  | 'storage'
  | 'projects'
  | 'audio'
  | null;
type ProjectsInfo = {
  canChooseFile: boolean;
  projects: ProjectCard[];
  canChoose: boolean;
  directory: string;
};
const bytes = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)} MB`
      : `${Math.ceil(n / 1000)} KB`;
const durationLabel = (n: number) =>
  `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
function aspectRatioLabel(width: number, height: number) {
  let a = width,
    b = height;
  while (b) [a, b] = [b, a % b];
  return width / a === 7 && height / a === 3 ? '21:9' : `${width / a}:${height / a}`;
}
function IconButton({
  title,
  children,
  onClick,
  active,
  disabled,
}: {
  title: string;
  children: React.ReactNode;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      className={`icon-button ${active ? 'active' : ''}`}
      aria-label={title}
      title={title}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export default function App() {
  const [state, setState] = useState<EditorState | null>(null),
    [error, setError] = useState(''),
    [toast, setToast] = useState(''),
    [online, setOnline] = useState(true);
  const [nameDraft, setNameDraft] = useState('');
  const [storage, setStorage] = useState<{ directory: string; canChoose: boolean } | null>(null);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileDragDepth = useRef(0);
  const [time, setTime] = useState(1.6),
    [playing, setPlaying] = useState(false),
    [shuttleRate, setShuttleRate] = useState(1),
    [clipboardIds, setClipboardIds] = useState<string[]>([]),
    [proxy, setProxy] = useState(true),
    [previewMuted, setPreviewMuted] = useState(false);
  const [volumePreview, setVolumePreview] = useState<{ clipId: string; volume: number } | null>(
    null
  );
  const previewVolume = useCallback((clipId: string, volume: number | null) => {
    if (volume !== null) resumeAudio();
    setVolumePreview((current) =>
      volume === null ? (current?.clipId === clipId ? null : current) : { clipId, volume }
    );
  }, []);
  const [section, setSection] = useState('media'),
    [filter, setFilter] = useState('all'),
    [search, setSearch] = useState(''),
    [mediaSelection, setMediaSelection] = useState<string | null>(null);
  const [modal, setModal] = useState<Modal>('projects'),
    [fileMenu, setFileMenu] = useState(false),
    [inspector, setInspector] = useState(true),
    [sidebar, setSidebar] = useState(true);
  const [editMedia, setEditMedia] = useState<Media>();
  const [capturing, setCapturing] = useState(false);
  const [projectsInfo, setProjectsInfo] = useState<ProjectsInfo | null>(null);
  const [newProjectName, setNewProjectName] = useState('');
  const [projectLocation, setProjectLocation] = useState<{ id: string; directory: string } | null>(
    null
  );
  const [projectParent, setProjectParent] = useState('');
  const [projectBusy, setProjectBusy] = useState(false);
  useEffect(() => {
    if (modal === 'projects') {
      let alive = true;
      const refresh = () =>
        request<ProjectsInfo>('/api/projects')
          .then((info) => {
            if (alive) setProjectsInfo(info);
          })
          .catch((err) => {
            if (alive) setError(String(err));
          });
      void refresh();
      const timer = setInterval(() => void refresh(), 4000);
      setPlaying(false);
      return () => {
        alive = false;
        clearInterval(timer);
      };
    }
  }, [modal]);
  const [zoom, setZoom] = useState(48),
    [snap, setSnap] = useState(true),
    [sidebarWidth, setSidebarWidth] = useState(270),
    [timelineHeight, setTimelineHeight] = useState(310);
  const [connection, setConnection] = useState<{
      endpoint: string;
      token: string;
      approvedRoots: string[];
    } | null>(null),
    [showToken, setShowToken] = useState(false),
    [copied, setCopied] = useState(false);
  const [exportPreset, setExportPreset] = useState<ExportPreset>('mp4');
  const [canChooseMedia, setCanChooseMedia] = useState(false);
  const [processingBusy, setProcessingBusy] = useState(false);
  const [exportResolution, setExportResolution] = useState<string>(exportDefaults.resolution),
    [exportFps, setExportFps] = useState<string>(exportDefaults.fps),
    [exportQuality, setExportQuality] = useState<string>(exportDefaults.quality);
  const [bitratePreset, setBitratePreset] = useState<'standard' | 'teams' | 'quality'>('standard');
  const [videoBitrate, setVideoBitrate] = useState('');
  const [ratioRestore, setRatioRestore] = useState<{
    projectId: string;
    width: number;
    height: number;
  } | null>(null);
  const previousRatioProject = useRef<EditorState['project'] | null>(null);
  const [canChooseExport, setCanChooseExport] = useState(false);
  const [exportDestination, setExportDestination] = useState<{ id: string; path: string } | null>(
    null
  );
  const [choosingExport, setChoosingExport] = useState(false);
  useEffect(() => {
    request<{ canChoose: boolean }>('/api/media/picker')
      .then((info) => setCanChooseMedia(info.canChoose))
      .catch(() => {});
    request<{ canChoose: boolean }>('/api/export/location')
      .then((info) => setCanChooseExport(info.canChoose))
      .catch(() => {});
  }, []);
  const chooseExportLocation = async () => {
    const result = await request<{ destination: { id: string; path: string } | null }>(
      '/api/export/location',
      { preset: exportPreset }
    );
    if (result.destination) setExportDestination(result.destination);
    return result.destination;
  };
  const fileInput = useRef<HTMLInputElement>(null),
    projectInput = useRef<HTMLInputElement>(null),
    editor = useRef<HTMLDivElement>(null);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  useEffect(() => {
    const changed = () => setPreviewFullscreen(document.fullscreenElement === editor.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  function togglePreviewFullscreen() {
    const change = document.fullscreenElement
      ? document.exitFullscreen()
      : editor.current?.requestFullscreen();
    void change?.catch(fail);
  }
  const stateRef = useRef(state),
    playingRef = useRef(playing),
    timeRef = useRef(time),
    queue = useRef(Promise.resolve()),
    lastJobStatuses = useRef(new Map<string, string>());
  stateRef.current = state;
  playingRef.current = playing;
  timeRef.current = time;
  const acceptState = useCallback(
    (next: EditorState) =>
      setState((previous) =>
        previous &&
        previous.projectDirectory === next.projectDirectory &&
        previous.project.id === next.project.id &&
        previous.project.revision > next.project.revision
          ? previous
          : next
      ),
    []
  );
  const fail = useCallback(
    (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    []
  );
  useEffect(() => {
    if (state?.recording?.status === 'saved') setToast('Recording saved to the media library.');
    if (state?.recording?.status === 'failed')
      setError(state.recording.error ?? 'Recording failed.');
  }, [state?.recording?.status]);
  const openSavedProject = async (id?: string, fromFile = false) => {
    setProjectBusy(true);
    try {
      await queue.current;
      const next = await request<EditorState & { cancelled: boolean; openedFile?: string }>(
        fromFile ? '/api/projects/open-file' : '/api/projects/open',
        id ? { id } : {}
      );
      acceptState(next);
      // Browsing cancellation leaves the chooser open.
      if (next.cancelled) return;
      setModal(null);
      setPlaying(false);
      setToast(
        `Opened ${next.openedFile ?? 'folder autosave'} · ${next.project.clips.length} clips. ${fromFile ? 'Saved edits loaded.' : 'To load a named saved timeline, use Open saved project file.'}`
      );
      setTime(0);
      setMediaSelection(null);
      setExportDestination(null);
    } catch (err) {
      fail(err);
    } finally {
      setProjectBusy(false);
    }
  };
  const op = useCallback(
    (operation: Operation) => {
      queue.current = queue.current.then(async () => {
        try {
          acceptState(await edit(operation));
        } catch (err) {
          fail(err);
        }
      });
      return queue.current;
    },
    [acceptState, fail]
  );
  const action = useCallback(
    (url: string, body?: unknown) => {
      queue.current = queue.current.then(async () => {
        try {
          const next = await request<EditorState>(url, body);
          if (next.project) acceptState(next);
        } catch (err) {
          fail(err);
        }
      });
    },
    [acceptState, fail]
  );
  const select = useCallback(
    (id: string | null) => {
      setState((s) => (s ? { ...s, project: { ...s.project, selectedId: id } } : s));
      op({ type: 'select', clipId: id });
    },
    [op]
  );
  useEffect(() => {
    let alive = true,
      initialized = false,
      events: EventSource | undefined,
      reconnect: ReturnType<typeof setTimeout>;
    const receive = (s: EditorState) => {
      if (!alive) return;
      acceptState(s);
      setOnline(true);
      setError((e) => (e.startsWith('The local backend') ? '' : e));
      if (!initialized) {
        setTime(Math.min(1.6, projectDuration(s.project)));
        initialized = true;
      }
    };
    const connect = () => {
      if (!alive) return;
      void request<EditorState>('/api/state')
        .then(receive)
        .catch(() => {
          if (alive) {
            setOnline(false);
            if (!initialized) setError('The local backend is unavailable. Reconnecting…');
          }
        });
      events = new EventSource('/api/events');
      events.onmessage = (e) => receive(JSON.parse(e.data));
      events.addEventListener('job', (e) => {
        if (!alive) return;
        const updated = JSON.parse((e as MessageEvent).data);
        setState((prev) =>
          prev
            ? {
                ...prev,
                jobs: prev.jobs.some((j) => j.id === updated.id)
                  ? prev.jobs.map((j) => (j.id === updated.id ? updated : j))
                  : [...prev.jobs, updated],
              }
            : prev
        );
      });
      events.onerror = () => {
        events?.close();
        if (alive) {
          setOnline(false);
          reconnect = setTimeout(connect, 1500);
        }
      };
    };
    connect();
    return () => {
      alive = false;
      events?.close();
      clearTimeout(reconnect);
    };
  }, [acceptState, fail]);
  useEffect(() => {
    if (!error) return;
    const id = setTimeout(() => setError(''), 10000);
    return () => clearTimeout(id);
  }, [error]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(
      () => setToast(''),
      toast === 'We matched your media size.' ? 5000 : 3500
    );
    return () => clearTimeout(id);
  }, [toast]);
  useEffect(() => {
    const next = state?.project;
    const previous = previousRatioProject.current;
    previousRatioProject.current = next ?? null;
    if (!next || !previous || previous.id !== next.id) return;
    if (
      previous.settings.aspectRatioManuallyUpdated === false &&
      next.settings.aspectRatioManuallyUpdated === true &&
      next.clips.length > previous.clips.length &&
      (next.settings.width !== previous.settings.width ||
        next.settings.height !== previous.settings.height)
    ) {
      setRatioRestore({
        projectId: next.id,
        width: previous.settings.width,
        height: previous.settings.height,
      });
      setToast('We matched your media size.');
    }
  }, [state?.project]);
  useEffect(() => {
    for (const job of state?.jobs ?? []) {
      const previous = lastJobStatuses.current.get(job.id);
      if (previous && previous !== job.status) {
        if (job.status === 'failed') setError(`${job.name}: ${job.error}`);
        if (job.status === 'done' && job.kind !== 'prepare')
          setToast(
            job.kind === 'export'
              ? job.savedTo
                ? `Video saved to ${job.savedTo}`
                : 'Your export is ready to download.'
              : job.kind === 'analysis'
                ? 'Audio levels are ready.'
                : `${job.name} added to your library.`
          );
      }
      lastJobStatuses.current.set(job.id, job.status);
    }
  }, [state?.jobs]);
  const p = state?.project,
    duration = p ? projectDuration(p) : 0,
    selected = p?.clips.find((c) => c.id === p.selectedId);
  useEffect(() => setNameDraft(p?.name ?? ''), [p?.id, p?.name]);
  useEffect(() => {
    setPlaying(false);
    setTime(0);
    setMediaSelection(null);
    setExportDestination(null);
    setConnection(null);
    setVolumePreview(null);
  }, [p?.id, state?.projectDirectory]);
  useEffect(() => {
    if (state && time > duration) {
      setTime(duration);
      setPlaying(false);
    }
  }, [duration, time, state]);
  const shuttleRef = useRef(shuttleRate);
  shuttleRef.current = shuttleRate;
  useEffect(() => {
    if (!playing) {
      setShuttleRate(1);
      return;
    }
    let frame = 0,
      previous = performance.now();
    const tick = (now: number) => {
      const proj = stateRef.current?.project;
      const step = stepPlayback({
        time: timeRef.current,
        now,
        previous,
        shuttleRate: shuttleRef.current,
        duration: proj ? projectDuration(proj) : 0,
        inPoint: proj?.inPoint,
        outPoint: proj?.outPoint,
      });
      previous = now;
      timeRef.current = step.time;
      setTime(step.time);
      if (!step.playing) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  function togglePlay() {
    if (duration <= 0) return;
    resumeAudio();
    if (time >= duration) {
      timeRef.current = 0;
      setTime(0);
    }
    setPlaying((v) => !v);
  }
  function seek(t: number) {
    setTime(Math.max(0, Math.min(duration, t)));
    setPlaying(false);
  }
  const save = useCallback(async () => {
    try {
      const response = await fetch('/api/project/save');
      if (!response.ok) throw Error('Could not save the project.');
      const blob = await response.blob(),
        url = URL.createObjectURL(blob),
        a = document.createElement('a');
      a.href = url;
      a.download = `${stateRef.current?.project.name ?? 'project'}.ocut`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setToast('Project saved.');
    } catch (err) {
      fail(err);
    }
  }, [fail]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !modal && document.fullscreenElement === editor.current) {
        e.preventDefault();
        void document.exitFullscreen().catch(fail);
        return;
      }
      const element = e.target as HTMLElement;
      if (!modal && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyR') {
        const selector = document.getElementById('aspect_ratio_selector');
        if (selector) {
          e.preventDefault();
          selector.focus();
        }
        return;
      }
      if (element.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (e.key === 'Escape') {
        if (projectBusy) return;
        setModal(null);
        setFileMenu(false);
        return;
      }
      if (modal) return;
      const current = stateRef.current,
        c = current ? editingClip(current.project, timeRef.current) : undefined;
      const editable = !!c && !current?.project.tracks.find((t) => t.id === c.trackId)?.locked;
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.code === 'Space') {
        e.preventDefault();
        if (!current?.project.clips.length) return;
        resumeAudio();
        if (timeRef.current >= projectDuration(current.project)) {
          timeRef.current = 0;
          setTime(0);
        }
        setPlaying((v) => !v);
      } else if (ctrl && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey ? current?.canRedo : current?.canUndo)
          action(e.shiftKey ? '/api/redo' : '/api/undo', {});
      } else if (ctrl && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        if (current?.canRedo) action('/api/redo', {});
      } else if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      } else if (ctrl && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        setModal('projects');
      } else if (ctrl && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        void chooseMedia();
      } else if (ctrl && e.key.toLowerCase() === 'd' && c && editable) {
        e.preventDefault();
        op({ type: 'duplicateClip', clipId: c.id });
      } else if (ctrl && e.key.toLowerCase() === 'c' && current) {
        const ids = selectedClipIds(current.project);
        if (ids.length) {
          e.preventDefault();
          setClipboardIds(ids);
          setToast(`Copied ${ids.length} clip${ids.length > 1 ? 's' : ''}.`);
        }
      } else if (ctrl && e.key.toLowerCase() === 'v' && clipboardIds.length) {
        e.preventDefault();
        op({ type: 'pasteClips', clipIds: clipboardIds, at: timeRef.current });
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && current) {
        const ids = selectedClipIds(current.project);
        if (e.shiftKey && c && editable) {
          e.preventDefault();
          op({ type: 'rippleDelete', clipId: c.id });
        } else if (ids.length > 1) {
          e.preventDefault();
          op({ type: 'deleteClips', clipIds: ids });
        } else if (c && editable) {
          e.preventDefault();
          op({ type: 'deleteClip', clipId: c.id });
        }
      } else if (!ctrl && e.key.toLowerCase() === 's' && c && editable) {
        e.preventDefault();
        if (canSplitClip(c, timeRef.current))
          op({ type: 'splitClip', clipId: c.id, time: timeRef.current });
      } else if (!ctrl && e.key.toLowerCase() === 'm' && current) {
        e.preventDefault();
        op({
          type: 'addMarker',
          time: timeRef.current,
          label: `Marker ${(current.project.markers?.length ?? 0) + 1}`,
        });
      } else if (!ctrl && !e.altKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        op({ type: 'setRange', inPoint: timeRef.current });
      } else if (!ctrl && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        op({ type: 'setRange', outPoint: timeRef.current });
      } else if (e.altKey && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        op({ type: 'setRange', inPoint: null, outPoint: null });
      } else if (!ctrl && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPlaying(false);
        setShuttleRate(1);
      } else if (!ctrl && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        resumeAudio();
        setShuttleRate((r) => (!playingRef.current || r <= 0 ? 1 : Math.min(4, r * 2)));
        setPlaying(true);
      } else if (!ctrl && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setShuttleRate((r) => (!playingRef.current || r >= 0 ? -1 : Math.max(-4, r * 2)));
        setPlaying(true);
      } else if (e.key.toLowerCase() === 'n') setSnap((v) => !v);
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        const fps = Number(current?.project.settings.fps ?? 30);
        setTime((t) =>
          Math.max(
            0,
            Math.min(
              current ? projectDuration(current.project) : 0,
              t + ((e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1)) / fps
            )
          )
        );
      } else if (e.key === 'Home') {
        setPlaying(false);
        setTime(0);
      } else if (e.key === 'End' && current) {
        setPlaying(false);
        setTime(projectDuration(current.project));
      } else if (e.key === '?') setModal('shortcuts');
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [modal, action, op, save, projectBusy, fail, clipboardIds]);
  async function chooseMedia() {
    if (!canChooseMedia) {
      fileInput.current?.click();
      return;
    }
    try {
      const jobs = await request<unknown[]>('/api/media/picker', {});
      if (jobs.length) {
        setSection('media');
        setSidebar(true);
        setToast(jobs.length + ' files queued for import.');
      }
    } catch (err) {
      fail(err);
    }
  }
  async function configureProcessing(mode: 'auto' | 'cpu', device: number) {
    setProcessingBusy(true);
    try {
      setState(await request('/api/processing', { mode, device }));
    } catch (err) {
      fail(err);
    } finally {
      setProcessingBusy(false);
    }
  }
  async function importFiles(files: FileList | File[], placement?: ImportPlacement) {
    if (!files.length) return;
    const form = new FormData();
    Array.from(files).forEach((f) => form.append('files', f));
    if (placement) form.append('placement', JSON.stringify(placement));
    try {
      const response = await fetch('/api/media/import', { method: 'POST', body: form });
      const data = await response.json();
      if (!response.ok) throw Error(data.error);
      setToast(`${files.length} ${files.length === 1 ? 'file' : 'files'} queued for import.`);
    } catch (err) {
      fail(err);
    }
  }
  function addMedia(m: Media) {
    if (!p) return;
    const t = p.tracks.find(
      (t) => t.kind === (m.kind === 'audio' ? 'audio' : 'video') && !t.locked
    );
    if (!t) {
      setError(`Add an unlocked ${m.kind === 'audio' ? 'audio' : 'video'} track first.`);
      return;
    }
    op({ type: 'addClip', mediaId: m.id, trackId: t.id, start: time });
  }
  function revealMedia(image: Media) {
    setSection('media');
    setSidebar(true);
    setFilter('all');
    setSearch('');
    setMediaSelection(image.id);
  }
  async function takeScreenshot(options: Screenshot) {
    setModal(null);
    setCapturing(true);
    try {
      const { media: image } = await photoAction('screenshot', options);
      revealMedia(image);
      setEditMedia(image);
      setModal('photo');
    } catch (err) {
      fail(err);
    } finally {
      setCapturing(false);
    }
  }
  async function openConnection() {
    setModal('connection');
    try {
      setConnection(await request('/api/connection'));
    } catch (err) {
      fail(err);
    }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard is unavailable. Select and copy the configuration below.');
    }
  }
  function transition(style: Clip['transition'] | 'fade-out') {
    if (!selected) {
      setError('Select a video or title clip on the timeline first.');
      return;
    }
    if (selected.kind === 'audio') {
      setError('Choose a video or title clip for a visual transition.');
      return;
    }
    op({
      type: 'updateClip',
      clipId: selected.id,
      patch:
        style === 'fade-out'
          ? { transitionOut: 'fade', transitionOutDuration: 0.5 }
          : style === 'cut'
            ? { transition: 'cut', transitionOut: 'cut' }
            : { transition: style, transitionDuration: 0.5 },
    });
  }
  function resize(e: React.PointerEvent, kind: 'sidebar' | 'timeline') {
    const startX = e.clientX,
      startY = e.clientY,
      width = sidebarWidth,
      height = timelineHeight;
    e.currentTarget.setPointerCapture(e.pointerId);
    const move = (event: PointerEvent) => {
      if (kind === 'sidebar')
        setSidebarWidth(Math.max(220, Math.min(400, width + event.clientX - startX)));
      else
        setTimelineHeight(
          Math.max(220, Math.min(window.innerHeight - 300, height - event.clientY + startY))
        );
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end, { once: true });
  }
  const activeJobs =
    state?.jobs.filter((j) => j.status === 'running' || j.status === 'queued') ?? [];
  const latestExport = [...(state?.jobs ?? [])].reverse().find((j) => j.kind === 'export');
  const libraryFilter = section === 'audio' ? 'audio' : filter;
  const media =
    p?.media.filter(
      (m) =>
        (libraryFilter === 'all' || m.kind === libraryFilter) &&
        m.name.toLowerCase().includes(search.toLowerCase())
    ) ?? [];
  if (!p || !state)
    return (
      <div className="boot-screen">
        <div className="brand-mark">
          <Clapperboard size={25} />
        </div>
        <h1>OpenCutStudio</h1>
        <LoaderCircle className="spin" size={20} />
        <p>{error || 'Opening your editing room…'}</p>
        {error && (
          <button className="primary-button" onClick={() => location.reload()}>
            Try again
          </button>
        )}
      </div>
    );
  return (
    <div
      className="app-shell"
      ref={editor}
      onDragEnterCapture={(e) => {
        if (modal === 'projects') return;
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        fileDragDepth.current++;
        setDraggingFiles(true);
      }}
      onDragOverCapture={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeaveCapture={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
        if (!fileDragDepth.current) setDraggingFiles(false);
      }}
      onDragEndCapture={() => {
        fileDragDepth.current = 0;
        setDraggingFiles(false);
      }}
      onDropCapture={(e) => {
        fileDragDepth.current = 0;
        setDraggingFiles(false);
        if (!e.dataTransfer.types.includes('Files') && !e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.dataTransfer.files.length) return;
        if (modal === 'projects') {
          setError('Open or create a project before importing media.');
          return;
        }
        const lane = (e.target as Element).closest<HTMLElement>('[data-track]');
        let placement: ImportPlacement | undefined;
        if (lane) {
          const track = p.tracks.find((t) => t.id === lane.dataset.track);
          if (!track || track.locked || track.kind === 'title') {
            setError('Drop media onto an unlocked video or audio track.');
            return;
          }
          const fps = Number(p.settings.fps);
          placement = {
            trackId: track.id,
            start:
              Math.round(
                Math.max(0, (e.clientX - lane.getBoundingClientRect().left) / zoom) * fps
              ) / fps,
          };
        }
        setSidebar(true);
        setSection('media');
        setFilter('all');
        setSearch('');
        void importFiles(e.dataTransfer.files, placement);
      }}
      style={
        {
          '--sidebar-width': `${sidebarWidth}px`,
          '--timeline-height': `${timelineHeight}px`,
        } as React.CSSProperties
      }
    >
      {draggingFiles && (
        <div className="file-drop-overlay" role="status">
          <div className="file-drop-message">
            <Upload size={32} />
            <strong>Drop files to import</strong>
            <span>
              Drop onto a track to add to the timeline, or elsewhere to import to your library.
            </span>
          </div>
        </div>
      )}
      <input
        className="hidden"
        ref={fileInput}
        type="file"
        multiple
        accept="video/*,audio/*,image/*,.mkv,.flac,.m4a,.ts,.mts,.m2ts,.mxf,.mpeg,.mpg,.wmv,.ogv,.bmp,.tif,.tiff"
        onChange={(e) => {
          if (e.target.files) void importFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        className="hidden"
        ref={projectInput}
        type="file"
        accept=".ocut,.json"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            const data = JSON.parse(await f.text());
            await queue.current;
            acceptState(await request('/api/project/open', data));
            setTime(0);
            setPlaying(false);
            setModal(null);
            setMediaSelection(null);
            setExportDestination(null);
            setToast(`Opened ${f.name} · ${data.clips.length} clips. Saved edits loaded.`);
          } catch (err) {
            fail(err);
          }
        }}
      />
      <header className="app-header">
        <a
          className="brand"
          href="/"
          aria-label="OpenCutStudio home"
          onClick={(e) => {
            e.preventDefault();
            setModal('projects');
          }}
        >
          <span className="brand-mark">
            <Clapperboard size={21} />
          </span>
          <span>
            OpenCutStudio<span className="brand-beta">BETA</span>
          </span>
        </a>
        <div className="header-divider" />
        <div className="file-menu-wrap">
          <button
            className={`header-menu ${fileMenu ? 'active' : ''}`}
            onClick={() => setFileMenu(!fileMenu)}
          >
            File
            <ChevronDown size={12} />
          </button>
          {fileMenu && (
            <>
              <div className="menu-backdrop" onClick={() => setFileMenu(false)} />
              <div className="dropdown file-dropdown">
                <button
                  onClick={() => {
                    setModal('projects');
                    setTime(0);
                    setPlaying(false);
                    setFileMenu(false);
                  }}
                >
                  <Plus size={15} />
                  New project
                </button>
                <button
                  onClick={() => {
                    setModal('projects');
                    setFileMenu(false);
                  }}
                >
                  <FolderOpen size={15} />
                  Open project<kbd>Ctrl O</kbd>
                </button>
                <button
                  onClick={() => {
                    if (projectsInfo?.canChooseFile) void openSavedProject(undefined, true);
                    else projectInput.current?.click();
                    setFileMenu(false);
                  }}
                >
                  <ArrowDownToLine size={15} /> Open saved project file
                </button>
                <button
                  onClick={() => {
                    void save();
                    setFileMenu(false);
                  }}
                >
                  <Download size={15} />
                  Save project<kbd>Ctrl S</kbd>
                </button>
                <button
                  onClick={() => {
                    setFileMenu(false);
                    setModal('storage');
                    void request<{ directory: string; canChoose: boolean }>('/api/storage')
                      .then(setStorage)
                      .catch(fail);
                  }}
                >
                  <HardDrive size={15} />
                  Project folder
                </button>
                <hr />
                <button
                  onClick={() => {
                    void chooseMedia();
                    setFileMenu(false);
                  }}
                >
                  <Upload size={15} />
                  Import media<kbd>Ctrl I</kbd>
                </button>
                <button
                  onClick={() => {
                    setModal('export');
                    setFileMenu(false);
                  }}
                >
                  <ArrowUpFromLine size={15} />
                  {exportPreset === 'wav' ? 'Export audio' : 'Export video'}
                </button>
                <hr />
                <button
                  onClick={async () => {
                    setFileMenu(false);
                    try {
                      const res = await request<{ removed: number; freedBytes: number }>(
                        '/api/media/cleanup',
                        {}
                      );
                      setToast(
                        res.removed
                          ? `Removed ${res.removed} unused asset${res.removed > 1 ? 's' : ''} (${bytes(res.freedBytes)} freed).`
                          : 'No unused media to clean.'
                      );
                    } catch (err) {
                      fail(err);
                    }
                  }}
                >
                  <HardDrive size={15} />
                  Clean unused media
                </button>
                <button
                  disabled={!p.markers?.length}
                  onClick={async () => {
                    setFileMenu(false);
                    const text = markersToChapters(p.markers ?? []);
                    if (text) {
                      await navigator.clipboard?.writeText(text).catch(() => {});
                      setToast('Copied YouTube chapters to clipboard.');
                    }
                  }}
                >
                  <Copy size={15} />
                  Copy YouTube chapters
                </button>
              </div>
            </>
          )}
        </div>
        <button
          className="header-menu view-button"
          onClick={() => {
            setSidebar((v) => !v);
            setInspector((v) => !v);
          }}
        >
          View
        </button>
        <div className="project-heading">
          <span className="project-label">PROJECT</span>
          <input
            aria-label="Project name"
            value={nameDraft}
            maxLength={100}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={(e) => {
              const name = e.target.value.trim();
              if (name && name !== p.name) op({ type: 'rename', name });
              else setNameDraft(p.name);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
          <span className={`saved-badge ${!online ? 'offline' : ''}`}>
            <CheckCheck size={13} />
            {online ? 'All changes saved' : 'Reconnecting…'}
          </span>
        </div>
        <div className="header-right">
          <IconButton title="Keyboard shortcuts" onClick={() => setModal('shortcuts')}>
            <Keyboard size={18} />
          </IconButton>
          <button
            className="screenshot-button"
            title="Take screenshot"
            aria-label="Take screenshot"
            disabled={capturing || !state.recording}
            onClick={() => {
              setPlaying(false);
              setModal('screenshot');
            }}
          >
            <Camera size={17} />
          </button>
          {state.recording && !(modal && recordingActive(state.recording)) && (
            <RecordingButton
              state={state.recording}
              open={() => {
                setPlaying(false);
                setModal('recording');
              }}
              fail={fail}
            />
          )}
          <button className="assistant-button" onClick={() => void openConnection()}>
            <Sparkles size={14} />
            <span>Connect assistant</span>
            <span className={`connection-dot ${state.mcp.connected ? 'connected' : ''}`} />
          </button>
          <button className="primary-button export-button" onClick={() => setModal('export')}>
            <ArrowUpFromLine size={15} />
            Export
            <ChevronDown size={12} />
          </button>
        </div>
      </header>
      {state.recovered && (
        <div className="recovery-banner">
          <Check size={14} />
          Your last session was recovered. All autosaved edits are here.
          <button onClick={() => action('/api/recovery/dismiss', {})}>
            Got it
            <X size={12} />
          </button>
        </div>
      )}
      <div className="workspace">
        <nav className="nav-rail">
          {[
            { id: 'media', label: 'Media', icon: FolderOpen },
            { id: 'audio', label: 'Audio', icon: AudioLines },
            { id: 'text', label: 'Text', icon: Type },
            { id: 'transitions', label: 'Transitions', icon: WandSparkles },
          ].map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={section === id && sidebar ? 'active' : ''}
              onClick={() => {
                setSection(id);
                setSidebar(true);
              }}
              title={label}
            >
              <Icon size={21} />
              <span>{label}</span>
            </button>
          ))}
          <div className="rail-spacer" />
          <button
            className={section === 'settings' && sidebar ? 'active' : ''}
            onClick={() => {
              setSection('settings');
              setSidebar(true);
            }}
            title="Project settings"
          >
            <Settings2 size={20} />
            <span>Settings</span>
          </button>
          <button onClick={() => setModal('shortcuts')} title="Help">
            <CircleHelp size={20} />
            <span>Help</span>
          </button>
        </nav>
        {sidebar && (
          <>
            <aside className="library-panel">
              <div className="panel-heading">
                <span>
                  {section === 'media'
                    ? 'Media library'
                    : section === 'audio'
                      ? 'Audio library'
                      : section === 'text'
                        ? 'Text & titles'
                        : section === 'transitions'
                          ? 'Transitions'
                          : 'Project settings'}
                </span>
                <IconButton title="Hide library" onClick={() => setSidebar(false)}>
                  <PanelLeftClose size={15} />
                </IconButton>
              </div>
              {(section === 'media' || section === 'audio') && (
                <>
                  <div className="library-top">
                    <button className="import-button" onClick={() => void chooseMedia()}>
                      <Plus size={16} />
                      Import media
                      <span>
                        <Upload size={14} />
                      </span>
                    </button>
                    {section === 'audio' && state.recording && (
                      <button
                        className="import-button mic-button"
                        disabled={recordingActive(state.recording)}
                        onClick={() => {
                          setPlaying(false);
                          setModal('microphone');
                        }}
                      >
                        <Mic size={16} /> Record audio
                      </button>
                    )}
                    <div className="search-field">
                      <Search size={14} />
                      <input
                        aria-label="Search media"
                        placeholder="Search your media"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                      {search && (
                        <button onClick={() => setSearch('')} aria-label="Clear search">
                          <X size={12} />
                        </button>
                      )}
                    </div>
                    {section !== 'audio' && (
                      <div className="library-tabs">
                        {['all', 'video', 'audio', 'image'].map((t) => (
                          <button
                            key={t}
                            className={filter === t ? 'active' : ''}
                            onClick={() => setFilter(t)}
                          >
                            {t === 'all'
                              ? 'All'
                              : t === 'image'
                                ? 'Images'
                                : t === 'video'
                                  ? 'Video'
                                  : 'Audio'}
                            {t === 'all' && <span>{p.media.length}</span>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="library-scroll">
                    <div className="library-list-heading">
                      <span>{section === 'audio' ? 'YOUR SOUNDTRACK' : 'PROJECT MEDIA'}</span>
                      <span>{media.length} items</span>
                    </div>
                    <div className="media-grid">
                      {media.map((m) => {
                        const waveformOnly =
                          (!m.preparation || m.preparation === 'ready') &&
                          !!m.waveformPreparation &&
                          m.waveformPreparation !== 'ready';
                        const preparation = waveformOnly ? m.waveformPreparation : m.preparation;
                        return (
                          <div
                            key={m.id}
                            className={`media-card ${mediaSelection === m.id ? 'selected' : ''}`}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.setData('application/opencutstudio-media', m.id);
                              e.dataTransfer.effectAllowed = 'copy';
                              setMediaSelection(m.id);
                            }}
                            onClick={() => setMediaSelection(m.id)}
                            onDoubleClick={() => addMedia(m)}
                            tabIndex={0}
                            role="button"
                            aria-label={`${m.name}, ${m.kind}, ${durationLabel(m.duration)}. Double click to add to timeline.`}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') addMedia(m);
                            }}
                          >
                            <div className={`media-thumbnail ${m.kind}`}>
                              {m.thumbnail ? (
                                <img src={mediaUrl(m.thumbnail)} alt="" draggable={false} />
                              ) : (
                                <div className="audio-thumbnail">
                                  <Music2 size={22} />
                                  <Waveform values={m.waveform} />
                                </div>
                              )}
                              <span className="media-duration">{durationLabel(m.duration)}</span>
                              {(m.kind === 'image' || m.hasAudio) && (
                                <button
                                  className={m.kind === 'image' ? 'photo-edit' : 'audio-edit'}
                                  title={m.kind === 'image' ? 'Edit photo' : 'Edit audio'}
                                  aria-label={
                                    (m.kind === 'image' ? 'Edit photo ' : 'Edit audio ') + m.name
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setPlaying(false);
                                    setEditMedia(m);
                                    setModal(m.kind === 'image' ? 'photo' : 'audioEdit');
                                  }}
                                  onKeyDown={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                >
                                  <Pencil size={12} />
                                </button>
                              )}
                              <span className="media-type">
                                {m.kind === 'audio' ? (
                                  <Music2 size={11} />
                                ) : m.kind === 'image' ? (
                                  <Image size={11} />
                                ) : (
                                  <Film size={11} />
                                )}
                              </span>
                              <button
                                className="media-add"
                                title="Add to timeline"
                                aria-label={`Add ${m.name} to timeline`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  addMedia(m);
                                }}
                              >
                                <Plus size={14} />
                              </button>
                            </div>
                            {preparation && preparation !== 'ready' && (
                              <div className="media-preparation">
                                <small title={m.preparationError}>
                                  {waveformOnly
                                    ? preparation === 'failed'
                                      ? 'Waveform failed'
                                      : preparation === 'cancelled'
                                        ? 'Waveform cancelled'
                                        : 'Preparing waveform'
                                    : preparation === 'failed'
                                      ? 'Preview failed'
                                      : preparation === 'cancelled'
                                        ? 'Preview cancelled'
                                        : m.previewRequired
                                          ? 'Preparing preview'
                                          : 'Preparing media'}
                                </small>
                                {['failed', 'cancelled'].includes(preparation) ? (
                                  <button
                                    onDoubleClick={(e) => e.stopPropagation()}
                                    onKeyDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void request('/api/media/' + m.id + '/prepare', {}).catch(
                                        fail
                                      );
                                    }}
                                  >
                                    {waveformOnly ? 'Retry waveform' : 'Retry preview'}
                                  </button>
                                ) : (
                                  <button
                                    onDoubleClick={(e) => e.stopPropagation()}
                                    onKeyDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const job = state.jobs.find(
                                        (j) =>
                                          j.kind === 'prepare' &&
                                          j.mediaId === m.id &&
                                          ['queued', 'running'].includes(j.status)
                                      );
                                      if (job)
                                        void request('/api/jobs/' + job.id + '/cancel', {}).catch(
                                          fail
                                        );
                                    }}
                                  >
                                    {waveformOnly ? 'Cancel waveform' : 'Cancel preview'}
                                  </button>
                                )}
                              </div>
                            )}
                            <strong title={m.name}>{m.name.replace(/^\d+ · /, '')}</strong>
                            <span>
                              {m.kind === 'audio'
                                ? (m.name.split('.').pop()?.toUpperCase() ?? 'AUDIO') + ' · Audio'
                                : `${m.width} × ${m.height}`}
                              <span className="media-size">{bytes(m.size)}</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    {!media.length && (
                      <div className="library-empty">
                        <FolderOpen size={30} />
                        <strong>{search ? 'No matching media' : 'Room for your next story'}</strong>
                        <p>
                          {search
                            ? 'Try another search.'
                            : 'Drop files here or import videos, images, and audio.'}
                        </p>
                        {!search && (
                          <button className="secondary-button" onClick={() => void chooseMedia()}>
                            <Upload size={14} />
                            Choose files
                          </button>
                        )}
                      </div>
                    )}
                    <div className="library-tip">
                      <span className="tip-dot" />
                      <span>
                        Drag media to your timeline.
                        <br />
                        Double-click to add at the playhead.
                      </span>
                    </div>
                  </div>
                  <div className="library-footer">
                    <HardDrive size={13} />
                    <span>
                      {bytes(p.media.reduce((sum, m) => sum + m.size, 0))} in this project
                    </span>
                    <button
                      title="View background jobs"
                      aria-label="Background jobs"
                      onClick={() => setModal('jobs')}
                    >
                      {activeJobs.length ? (
                        <LoaderCircle size={14} className="spin" />
                      ) : (
                        <ListVideo size={14} />
                      )}
                    </button>
                  </div>
                </>
              )}
              {section === 'text' && (
                <div className="preset-panel">
                  <p className="panel-description">A few words can tell the whole story.</p>
                  <FontImport
                    clipId={selected?.kind === 'text' ? selected.id : undefined}
                    op={op}
                  />
                  {(p.fonts ?? []).map((font) => (
                    <div className="embedded-font" key={font.id}>
                      <span>{font.name}</span>
                      <button
                        aria-label={`Remove font ${font.name}`}
                        disabled={p.clips.some((c) => c.fontId === font.id)}
                        title="Select another font on titles using this font before removing it"
                        onClick={() => op({ type: 'removeFont', fontId: font.id })}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <label className="import-button caption-import">
                    Import captions
                    <input
                      type="file"
                      accept=".srt,.vtt,.json"
                      aria-label="Import captions"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file)
                          try {
                            op({ type: 'importCaptions', cues: parseCaptions(await file.text()) });
                          } catch (err) {
                            fail(err);
                          }
                      }}
                    />
                  </label>
                  <button
                    className="secondary-button full"
                    disabled={!p.clips.some((c) => c.kind === 'text')}
                    onClick={() => {
                      const content = captionsToSrt(
                        p.clips
                          .filter((c) => c.kind === 'text')
                          .map((c) => ({ text: c.text, start: c.start, duration: c.duration }))
                      );
                      const url = URL.createObjectURL(
                        new Blob([content], { type: 'text/plain;charset=utf-8' })
                      );
                      const link = document.createElement('a');
                      link.href = url;
                      link.download = `${p.name}-captions.srt`;
                      link.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }}
                  >
                    Download captions (SRT)
                  </button>
                  <button
                    className="import-button"
                    onClick={() => op({ type: 'addText', text: 'Your title here', start: time })}
                  >
                    <Plus size={16} />
                    Add a title
                  </button>
                  {[
                    {
                      label: 'Classic title',
                      text: 'A little further.',
                      font: 'Georgia',
                      size: 110,
                    },
                    { label: 'Clean & simple', text: 'YOUR NEXT CHAPTER', font: 'Inter', size: 64 },
                    { label: 'Lower third', text: 'A place to remember', font: 'Inter', size: 38 },
                  ].map((preset, i) => (
                    <button
                      className={`text-preset preset-${i}`}
                      key={preset.label}
                      onClick={() => {
                        queue.current = queue.current.then(async () => {
                          try {
                            const next = await edit({
                              type: 'addText',
                              text: preset.text,
                              start: time,
                            });
                            acceptState(
                              await edit({
                                type: 'updateClip',
                                clipId: next.project.selectedId!,
                                patch: {
                                  font: preset.font as Clip['font'],
                                  fontSize: preset.size,
                                  y: i === 2 ? 82 : 50,
                                  fadeIn: 0.4,
                                  fadeOut: 0.4,
                                },
                              })
                            );
                          } catch (err) {
                            fail(err);
                          }
                        });
                      }}
                    >
                      <span>{preset.text}</span>
                      <small>
                        {preset.label}
                        <Plus size={12} />
                      </small>
                    </button>
                  ))}
                  <p className="panel-description">
                    Select your title and open the Text tab to style it, animate words or
                    characters, and add keyframes.
                  </p>
                </div>
              )}
              {section === 'transitions' && (
                <div className="preset-panel">
                  <TransitionControls project={p} clip={selected} op={op} />
                  <p className="panel-description">
                    Give your moments a natural flow. Select a clip, then choose a transition.
                  </p>
                  {(['cut', 'fade', 'fade-out', 'dissolve'] as const).map((style) => (
                    <button
                      className={`transition-preset ${style}`}
                      key={style}
                      onClick={() => transition(style)}
                    >
                      <div>
                        <span />
                        <span />
                      </div>
                      <strong>
                        {style === 'cut'
                          ? 'Clean cut'
                          : style === 'fade'
                            ? 'Fade from black · Beginning'
                            : style === 'fade-out'
                              ? 'Fade to black · End'
                              : 'Cross dissolve'}
                      </strong>
                      <small>
                        {style === 'cut'
                          ? 'Straight to the next moment'
                          : style === 'fade'
                            ? 'A gentle beginning'
                            : style === 'fade-out'
                              ? 'A gentle ending'
                              : 'Blend overlapping moments'}
                        <Plus size={12} />
                      </small>
                    </button>
                  ))}
                  <div className="library-tip">
                    <span className="tip-dot" />
                    <span>
                      Set beginning and end lengths in the inspector. For a cross dissolve, overlap
                      two clips.
                    </span>
                  </div>
                </div>
              )}
              {section === 'settings' && (
                <div className="preset-panel settings-panel">
                  <p className="panel-description">Set the canvas for your story.</p>
                  <label className="select-field">
                    <span>Canvas</span>
                    <select
                      aria-label="Project canvas"
                      value={`${p.settings.width}x${p.settings.height}`}
                      onChange={(e) => {
                        const [width, height] = e.target.value.split('x').map(Number);
                        op({ type: 'settings', settings: { ...p.settings, width, height } });
                      }}
                    >
                      <option value="1920x1080">Landscape · 1920 × 1080</option>
                      <option value="1080x1920">Portrait · 1080 × 1920</option>
                      <option value="1080x1080">Square · 1080 × 1080</option>
                      <option value="1080x1350">Social portrait · 4:5 · 1080 × 1350</option>
                      <option value="1080x1620">Tall portrait · 2:3 · 1080 × 1620</option>
                      <option value="2520x1080">Widescreen · 21:9 · 2520 × 1080</option>
                      <option value="1440x1080">Classic · 4:3 · 1440 × 1080</option>
                      <option value="1280x720">Landscape · 1280 × 720</option>
                    </select>
                  </label>
                  <label className="select-field" hidden={exportPreset === 'wav'}>
                    <span>Frame rate</span>
                    <select
                      aria-label="Project frame rate"
                      value={p.settings.fps}
                      onChange={(e) =>
                        op({
                          type: 'settings',
                          settings: { ...p.settings, fps: e.target.value as '30' },
                        })
                      }
                    >
                      {['24', '25', '30', '60'].map((f) => (
                        <option key={f} value={f}>
                          {f} fps
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="check-field">
                    <input
                      type="checkbox"
                      checked={proxy}
                      onChange={(e) => setProxy(e.target.checked)}
                    />
                    <span>Use optimized preview media</span>
                  </label>
                  <p className="field-note">
                    Large and incompatible video files get a lower resolution preview during import.
                    Exports always use your original media.
                  </p>
                  <button className="secondary-button full" onClick={() => void openConnection()}>
                    <Sparkles size={14} />
                    Assistant connection
                  </button>
                  <button className="secondary-button full" onClick={() => setModal('jobs')}>
                    <ListVideo size={14} />
                    Background jobs
                  </button>
                  <p className="field-note">
                    {state.ffmpegAvailable
                      ? state.acceleration.encoding
                        ? `${state.acceleration.name}: NVIDIA encoding${state.acceleration.filtering ? ', CUDA effects' : ''}${state.acceleration.decoding ? ', GPU decoding' : ''}.`
                        : `CPU processing${state.acceleration.mode === 'cpu' ? ' selected' : ' (NVIDIA unavailable)'}.`
                      : 'FFmpeg is unavailable. Install FFmpeg to import and export.'}
                  </p>
                  <label className="select-field">
                    <span>Media processing</span>
                    <select
                      aria-label="Media processing"
                      disabled={processingBusy || activeJobs.length > 0}
                      value={state.acceleration.mode}
                      onChange={(e) =>
                        void configureProcessing(
                          e.target.value as 'auto' | 'cpu',
                          state.acceleration.device
                        )
                      }
                    >
                      <option value="auto">Auto · NVIDIA with CPU fallback</option>
                      <option value="cpu">CPU</option>
                    </select>
                  </label>
                  <label className="select-field">
                    <span>NVIDIA device</span>
                    <select
                      aria-label="NVIDIA device"
                      disabled={
                        processingBusy || activeJobs.length > 0 || state.acceleration.mode === 'cpu'
                      }
                      value={state.acceleration.device}
                      onChange={(e) =>
                        void configureProcessing(state.acceleration.mode, Number(e.target.value))
                      }
                    >
                      {(state.acceleration.devices?.length
                        ? state.acceleration.devices
                        : [{ id: state.acceleration.device, name: state.acceleration.name }]
                      ).map((device) => (
                        <option key={device.id} value={device.id}>
                          {device.id}: {device.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {state.acceleration.desktop && (
                    <p className="field-note">
                      Desktop GPU: {state.acceleration.desktop.adapters.join(', ')} · Compositing:{' '}
                      {state.acceleration.desktop.features.gpu_compositing ?? 'unknown'} · Video
                      decode: {state.acceleration.desktop.features.video_decode ?? 'unknown'}
                    </p>
                  )}
                  {Object.entries(state.acceleration.reasons).map(([stage, reason]) => (
                    <p className="field-note" key={stage}>
                      {stage}: {reason}
                    </p>
                  ))}
                </div>
              )}
            </aside>
            <div
              className="panel-resizer"
              onPointerDown={(e) => resize(e, 'sidebar')}
              title="Resize media library"
            />
          </>
        )}
        <main className="viewer-panel">
          <div className="viewer-heading">
            <div>
              <span className="viewer-title">Preview</span>
              <span className="sequence-chip">Sequence 01</span>
            </div>
            <div>
              <button
                className="preview-quality"
                onClick={() => {
                  setPlaying(false);
                  setModal('audio');
                }}
              >
                <AudioLines size={14} /> Audio levels
              </button>
              <button
                className="preview-quality"
                onClick={() => setProxy((v) => !v)}
                title="Toggle optimized preview"
              >
                {proxy ? 'Optimized' : 'Original'}
                <ChevronDown size={11} />
              </button>
              {!inspector && (
                <IconButton title="Show inspector" onClick={() => setInspector(true)}>
                  <PanelRightOpen size={15} />
                </IconButton>
              )}
              <IconButton
                title={previewFullscreen ? 'Exit fullscreen preview' : 'Expand preview'}
                active={previewFullscreen}
                onClick={togglePreviewFullscreen}
              >
                {previewFullscreen ? <Minimize2 size={16} /> : <Expand size={16} />}
              </IconButton>
            </div>
          </div>
          <div className="viewer-stage">
            <Preview
              project={p}
              time={time}
              playing={playing}
              proxy={proxy}
              muted={previewMuted}
              volumePreview={volumePreview}
              select={select}
              pause={() => setPlaying(false)}
              transformClip={(clipId, patch) => op({ type: 'updateClip', clipId, patch })}
              moveText={(clipId, patch) => {
                const c = p.clips.find((c) => c.id === clipId);
                const animatedPosition = c?.keyframes?.some(
                  (k) => k.property === 'x' || k.property === 'y'
                );
                const keyTime = Math.max(0, time - (c?.start ?? 0));
                op({
                  type: 'updateClip',
                  clipId,
                  patch: {
                    ...patch,
                    ...(animatedPosition
                      ? {
                          keyframes: [
                            ...(c?.keyframes ?? []).filter(
                              (k) =>
                                (k.property !== 'x' && k.property !== 'y') ||
                                Math.abs(k.time - keyTime) > 0.001
                            ),
                            {
                              property: 'x',
                              time: keyTime,
                              value: patch.x,
                              interpolation: 'linear',
                              mode: 'replace',
                            },
                            {
                              property: 'y',
                              time: keyTime,
                              value: patch.y,
                              interpolation: 'linear',
                              mode: 'replace',
                            },
                          ],
                        }
                      : {}),
                  },
                });
              }}
            />
          </div>
          <div className="viewer-controls">
            <div className="viewer-time">
              <span>{timecode(time, Number(p.settings.fps))}</span>
              <small>/ {timecode(duration, Number(p.settings.fps))}</small>
            </div>
            <div className="transport">
              <IconButton title="Go to start" onClick={() => seek(0)}>
                <SkipBack size={16} />
              </IconButton>
              <IconButton
                title="Previous frame"
                onClick={() => seek(time - 1 / Number(p.settings.fps))}
              >
                <ChevronLeft size={19} />
              </IconButton>
              <button
                className="play-button"
                aria-label={playing ? 'Pause' : 'Play'}
                title="Play / pause (Space)"
                onClick={togglePlay}
                disabled={!duration}
              >
                {playing ? (
                  <Pause size={17} fill="currentColor" />
                ) : (
                  <Play size={17} fill="currentColor" />
                )}
              </button>
              <IconButton
                title="Next frame"
                onClick={() => seek(time + 1 / Number(p.settings.fps))}
              >
                <ChevronRight size={19} />
              </IconButton>
              <IconButton title="Go to end" onClick={() => seek(duration)}>
                <SkipForward size={16} />
              </IconButton>
            </div>
            <div className="viewer-options">
              <label className="aspect-ratio-selector" title="Canvas aspect ratio (Alt/Option+R)">
                <span className="sr-only">Canvas aspect ratio</span>
                <select
                  id="aspect_ratio_selector"
                  aria-label="Canvas aspect ratio"
                  value={ratioForDimensions(p.settings.width, p.settings.height) ?? 'custom'}
                  onChange={(e) =>
                    op({ type: 'setAspectRatio', ratio: e.target.value as AspectRatio })
                  }
                >
                  {!ratioForDimensions(p.settings.width, p.settings.height) && (
                    <option value="custom">
                      Custom ({aspectRatioLabel(p.settings.width, p.settings.height)})
                    </option>
                  )}
                  {aspectRatios.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label} ({r.key})
                    </option>
                  ))}
                </select>
              </label>
              <IconButton
                title={previewMuted ? 'Unmute preview' : 'Mute preview'}
                onClick={() => setPreviewMuted((v) => !v)}
              >
                {previewMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </IconButton>
            </div>
          </div>
          <AudioMeter
            playing={playing}
            muted={previewMuted}
            projectKey={`${state.projectDirectory}/${p.id}`}
          />
        </main>
        {inspector && (
          <Inspector
            project={p}
            time={time}
            clip={selected}
            media={p.media.find((m) => m.id === selected?.mediaId)}
            op={op}
            onVolumePreview={previewVolume}
            locked={p.tracks.find((track) => track.id === selected?.trackId)?.locked}
            close={() => setInspector(false)}
          />
        )}
      </div>
      <div
        className="timeline-resizer"
        onPointerDown={(e) => resize(e, 'timeline')}
        title="Resize timeline"
      />
      <Timeline
        state={state}
        time={time}
        setTime={seek}
        playing={playing}
        op={op}
        action={action}
        zoom={zoom}
        setZoom={setZoom}
        snap={snap}
        setSnap={setSnap}
        select={select}
      />
      {activeJobs.length > 0 && modal !== 'jobs' && modal !== 'export' && (
        <button className="job-float" onClick={() => setModal('jobs')}>
          <LoaderCircle size={14} className="spin" />
          <span>
            {activeJobs[0].kind === 'import'
              ? 'Importing media'
              : activeJobs[0].kind === 'analysis'
                ? 'Analyzing audio'
                : activeJobs[0].kind === 'prepare'
                  ? 'Preparing preview'
                  : 'Exporting video'}
            <small>{activeJobs.length > 1 ? ` · ${activeJobs.length} jobs` : ''}</small>
          </span>
          <b>{Math.round(activeJobs[0].progress)}%</b>
        </button>
      )}
      {(error || toast) && (
        <div role={error ? 'alert' : 'status'} className={`toast ${error ? 'error' : ''}`}>
          {error ? <CircleHelp size={17} /> : <Check size={17} />}
          <span>{error || toast}</span>
          {!error &&
            toast === 'We matched your media size.' &&
            ratioRestore?.projectId === p.id && (
              <button
                onClick={() => {
                  op({
                    type: 'settings',
                    settings: {
                      ...p.settings,
                      width: ratioRestore.width,
                      height: ratioRestore.height,
                    },
                  });
                  setToast('');
                  setRatioRestore(null);
                }}
              >
                Undo
              </button>
            )}
          <button
            aria-label="Dismiss notification"
            onClick={() => {
              setError('');
              setToast('');
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {state.recording && (modal || previewFullscreen) && recordingActive(state.recording) && (
        <div className="record-overlay">
          <RecordingButton state={state.recording} open={() => setModal('recording')} fail={fail} />
        </div>
      )}
      {modal && (
        <div
          className={`modal-backdrop ${modal === 'projects' ? 'home-backdrop' : ''}`}
          onPointerDown={(e) => {
            if (!choosingFolder && !projectBusy && e.target === e.currentTarget) setModal(null);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
            className={`modal ${modal === 'photo' ? 'photo-modal' : modal === 'audioEdit' ? 'audio-edit-modal' : ''} ${modal === 'connection' ? 'connection-modal' : ''} ${modal === 'projects' ? 'projects-modal' : ''} ${modal === 'audio' ? 'audio-level-modal' : ''}`}
          >
            {modal !== 'projects' && (
              <button
                className="modal-close"
                aria-label="Close dialog"
                onClick={() => {
                  if (!choosingFolder && !projectBusy) setModal(null);
                }}
                disabled={choosingFolder || projectBusy}
              >
                <X size={19} />
              </button>
            )}
            {modal === 'screenshot' && state.recording && (
              <ScreenshotDialog
                capabilities={state.recording}
                time={time}
                duration={duration}
                capture={(options) => void takeScreenshot(options)}
              />
            )}
            {modal === 'photo' && editMedia && (
              <PhotoEditor
                key={editMedia.id}
                media={editMedia}
                busy={projectBusy}
                setBusy={setProjectBusy}
                done={(image) => {
                  revealMedia(image);
                  setModal(null);
                  setToast('Photo saved to the media library.');
                }}
              />
            )}
            {modal === 'audioEdit' && editMedia && (
              <AudioEditor
                key={editMedia.id}
                media={p.media.find((m) => m.id === editMedia.id) ?? editMedia}
                queued={() => {
                  setModal(null);
                  setSection('audio');
                  setSidebar(true);
                  setSearch('');
                  setToast('Saving audio to the library…');
                }}
              />
            )}
            {(modal === 'recording' || modal === 'microphone') && state.recording && (
              <RecordingDialog
                state={state.recording}
                microphone={modal === 'microphone'}
                close={() => setModal(null)}
                fail={fail}
              />
            )}
            {modal === 'audio' && (
              <AudioLevels
                state={state}
                action={action}
                locate={(clipId, start) => {
                  select(clipId);
                  seek(start);
                  setInspector(true);
                  setModal(null);
                }}
              />
            )}
            {modal === 'projects' && (
              <ProjectHome
                projects={projectsInfo?.projects ?? null}
                activeDirectory={state.projectDirectory}
                busy={projectBusy}
                blocked={activeJobs.length > 0}
                canChooseFolder={!!projectsInfo?.canChoose}
                assistantConnected={state.mcp.connected}
                onOpen={(id) => void openSavedProject(id)}
                onOpenFolder={() => void openSavedProject()}
                onOpenFile={() => {
                  if (projectsInfo?.canChooseFile) void openSavedProject(undefined, true);
                  else projectInput.current?.click();
                }}
                onResume={() => setModal(null)}
                createForm={
                  <form
                    className="new-project-form"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      setProjectBusy(true);
                      try {
                        await queue.current;
                        const next = await request<EditorState>('/api/projects/create', {
                          name: newProjectName,
                          ...(projectsInfo?.canChoose
                            ? { locationId: projectLocation?.id }
                            : { parentDirectory: projectParent }),
                        });
                        acceptState(next);
                        setTime(0);
                        setPlaying(false);
                        setMediaSelection(null);
                        setExportDestination(null);
                        setNewProjectName('');
                        setModal(null);
                        setToast('Project created. Your edits are saved automatically.');
                      } catch (err) {
                        fail(err);
                      } finally {
                        setProjectBusy(false);
                      }
                    }}
                  >
                    <h3>Start a new project</h3>
                    <label>
                      Project name
                      <input
                        aria-label="New project name"
                        value={newProjectName}
                        maxLength={80}
                        required
                        disabled={projectBusy}
                        onChange={(event) => setNewProjectName(event.target.value)}
                        placeholder="My video"
                      />
                    </label>
                    <div className="project-parent-field">
                      <span>Drive or parent folder</span>
                      {projectsInfo?.canChoose ? (
                        <>
                          <p className="storage-path">
                            {projectLocation?.directory ??
                              'Choose where your project folder will be created'}
                          </p>
                          <button
                            type="button"
                            disabled={projectBusy}
                            onClick={async () => {
                              setProjectBusy(true);
                              try {
                                const result = await request<{
                                  location: { id: string; directory: string } | null;
                                }>('/api/projects/location', {});
                                if (result.location) setProjectLocation(result.location);
                              } catch (err) {
                                fail(err);
                              } finally {
                                setProjectBusy(false);
                              }
                            }}
                          >
                            <FolderOpen size={14} /> Choose project location…
                          </button>
                        </>
                      ) : (
                        <input
                          aria-label="Project parent folder"
                          value={projectParent}
                          required
                          disabled={projectBusy}
                          onChange={(event) => setProjectParent(event.target.value)}
                          placeholder="Absolute folder path on this computer"
                        />
                      )}
                    </div>
                    <p className="modal-description">
                      A folder named {newProjectName.trim() || 'after your project'} will be created
                      here with your edits and media.
                    </p>
                    <button
                      type="submit"
                      className="primary-button full"
                      disabled={
                        projectBusy ||
                        !projectsInfo ||
                        !newProjectName.trim() ||
                        activeJobs.length > 0 ||
                        (projectsInfo.canChoose ? !projectLocation : !projectParent.trim())
                      }
                    >
                      <Plus size={16} /> {projectBusy ? 'Please wait…' : 'Create project'}
                    </button>
                    {activeJobs.length > 0 && (
                      <p className="modal-description">
                        Wait for imports and exports to finish before switching projects.
                      </p>
                    )}
                  </form>
                }
              />
            )}
            {modal === 'storage' && (
              <>
                <div className="modal-icon">
                  <HardDrive size={23} />
                </div>
                <h2 id="modal-title">Project folder</h2>
                <p className="modal-description">
                  Your autosave, imported media, previews, and exports live here.
                </p>
                <p className="storage-path">{storage?.directory ?? 'Loading…'}</p>
                <p className="modal-description">
                  Choose an empty folder on any drive. OpenCutStudio copies this project and its
                  media there, then uses the new folder for your edits. Both folders stay available
                  in your projects list.
                </p>
                {storage?.canChoose ? (
                  <button
                    className="primary-button"
                    disabled={choosingFolder}
                    onClick={async () => {
                      setChoosingFolder(true);
                      setPlaying(false);
                      try {
                        await queue.current;
                        setStorage(await request('/api/storage/choose', {}));
                      } catch (err) {
                        fail(err);
                      } finally {
                        setChoosingFolder(false);
                      }
                    }}
                  >
                    {choosingFolder ? (
                      <LoaderCircle size={16} className="spin" />
                    ) : (
                      <FolderOpen size={16} />
                    )}
                    {choosingFolder ? 'Choosing / copying folder…' : 'Choose folder…'}
                  </button>
                ) : (
                  storage && (
                    <p className="modal-description">
                      To change drives in the browser version, set VIDEO_EDITOR_DATA_DIR to an
                      absolute folder path before starting the server.
                    </p>
                  )
                )}
              </>
            )}
            {modal === 'export' && (
              <>
                <div className="modal-icon">
                  <ArrowUpFromLine size={23} />
                </div>
                <h2 id="modal-title">Ready for the world.</h2>
                <p className="modal-description">Export {p.name} from your original media.</p>
                <div className="export-summary">
                  <div>
                    <Film size={18} />
                    <span>
                      <strong>{p.name}</strong>
                      <small>
                        {durationLabel(duration)} duration · {p.clips.length} clips
                      </small>
                    </span>
                  </div>
                  <span>{exportPresets[exportPreset].label}</span>
                </div>
                <label className="select-field">
                  <span>Format</span>
                  <select
                    aria-label="Export format"
                    value={exportPreset}
                    onChange={(e) => {
                      setExportPreset(e.target.value as ExportPreset);
                      setExportDestination(null);
                    }}
                  >
                    {Object.entries(exportPresets).map(([id, preset]) => (
                      <option key={id} value={id}>
                        {preset.label}
                      </option>
                    ))}
                  </select>
                </label>
                {exportPreset !== 'wav' && (
                  <p className="field-note">
                    Output:{' '}
                    {(() => {
                      const d = exportSettings(p.settings, {
                        preset: exportPreset,
                        resolution: exportResolution,
                        fps: exportFps,
                        quality: exportQuality,
                      } as ExportOptions);
                      return d.width + ' × ' + d.height;
                    })()}{' '}
                    pixels
                  </p>
                )}
                <div className="export-options">
                  <label className="select-field" hidden={exportPreset === 'wav'}>
                    <span>Resolution</span>
                    <select
                      aria-label="Export resolution"
                      value={exportResolution}
                      onChange={(e) => setExportResolution(e.target.value)}
                    >
                      <option value="project">Project size</option>
                      <option value="2160">4K · 2160p</option>
                      <option value="1080">1080p · Full HD</option>
                      <option value="720">720p · HD</option>
                      <option value="480">480p · Small</option>
                    </select>
                  </label>
                  <label className="select-field" hidden={exportPreset === 'wav'}>
                    <span>Frame rate</span>
                    <select
                      aria-label="Export frame rate"
                      value={exportFps}
                      onChange={(e) => setExportFps(e.target.value)}
                    >
                      {['24', '25', '30', '60'].map((f) => (
                        <option key={f} value={f}>
                          {f} fps
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="select-field" hidden={!exportPresets[exportPreset].quality}>
                    <span>
                      {exportPreset === 'mp4' && (bitratePreset !== 'quality' || videoBitrate)
                        ? 'Encoder effort'
                        : 'Quality'}
                    </span>
                    <select
                      aria-label="Export quality"
                      value={exportQuality}
                      onChange={(e) => setExportQuality(e.target.value)}
                    >
                      <option value="high">High · More processing</option>
                      <option value="balanced">Balanced · Recommended</option>
                      <option value="small">
                        {exportPreset !== 'mp4' || (bitratePreset === 'quality' && !videoBitrate)
                          ? 'Small file · Easy to share'
                          : 'Fast · Less processing'}
                      </option>
                    </select>
                  </label>
                </div>
                {exportPreset === 'mp4' && (
                  <div className="export-encoding-options">
                    <label className="select-field">
                      <span>Bitrate mode</span>
                      <select
                        aria-label="Export bitrate mode"
                        value={bitratePreset}
                        onChange={(e) => setBitratePreset(e.target.value as typeof bitratePreset)}
                      >
                        <option value="standard">
                          Standard · Scales with resolution and frame rate
                        </option>
                        <option value="teams">Teams · Lower bandwidth</option>
                        <option value="quality">Constant quality · Variable file size</option>
                      </select>
                    </label>
                    <label className="select-field">
                      <span>Custom video bitrate (Mbps, optional)</span>
                      <input
                        aria-label="Export video bitrate"
                        type="number"
                        min="0.1"
                        max="200"
                        step="0.1"
                        value={videoBitrate}
                        placeholder="Automatic"
                        onChange={(e) => setVideoBitrate(e.target.value)}
                      />
                    </label>
                    <p>
                      {(() => {
                        const output = exportSettings(p.settings, {
                          preset: exportPreset,
                          resolution: exportResolution,
                          fps: exportFps,
                          quality: exportQuality,
                          bitratePreset,
                          ...(videoBitrate
                            ? { videoBitrate: Number(videoBitrate) * 1_000_000 }
                            : {}),
                        } as ExportOptions);
                        const target = output.videoBitrate;
                        return target === undefined
                          ? `Video bitrate follows the selected quality.`
                          : `Video target: ${(target / 1_000_000).toFixed(2)} Mbps (actual bitrate varies).`;
                      })()}{' '}
                      H.264 Main · keyframes at most 5 seconds apart · AAC stereo, 48 kHz, 192 kbps.
                    </p>
                  </div>
                )}
                <div className="export-location">
                  <span>Save location</span>
                  <p title={exportDestination?.path}>
                    {canChooseExport
                      ? (exportDestination?.path ?? 'Choose where to save your video')
                      : 'Download the finished video to choose where to save it.'}
                  </p>
                  {canChooseExport && (
                    <button
                      disabled={choosingExport}
                      onClick={async () => {
                        setChoosingExport(true);
                        try {
                          await chooseExportLocation();
                        } catch (err) {
                          fail(err);
                        } finally {
                          setChoosingExport(false);
                        }
                      }}
                    >
                      <FolderOpen size={14} /> Choose save location…
                    </button>
                  )}
                </div>
                {latestExport && (
                  <div className={`export-progress ${latestExport.status}`}>
                    <div>
                      <span>
                        {latestExport.status === 'done' ? (
                          <Check size={15} />
                        ) : latestExport.status === 'running' ||
                          latestExport.status === 'queued' ? (
                          <LoaderCircle size={15} className="spin" />
                        ) : (
                          <CircleHelp size={15} />
                        )}{' '}
                        {latestExport.status === 'done'
                          ? 'Your video is ready'
                          : latestExport.status === 'failed'
                            ? 'Export failed'
                            : latestExport.status === 'cancelled'
                              ? 'Export cancelled'
                              : `Exporting · ${Math.round(latestExport.progress)}%`}
                      </span>
                      {latestExport.status === 'running' || latestExport.status === 'queued' ? (
                        <button onClick={() => action(`/api/jobs/${latestExport.id}/cancel`, {})}>
                          Cancel
                        </button>
                      ) : (
                        latestExport.status === 'done' && (
                          <a href={`/exports/${latestExport.result}`} download>
                            <Download size={13} />
                            Download
                          </a>
                        )
                      )}
                    </div>
                    {latestExport.status === 'running' && (
                      <progress value={latestExport.progress} max={100} />
                    )}{' '}
                    {latestExport.processing && <p>{processingLabel(latestExport.processing)}</p>}
                    {latestExport.processing?.fallback.map((reason, i) => (
                      <p key={i}>Fallback: {reason}</p>
                    ))}
                    {latestExport.error && <p>{latestExport.error}</p>}
                    {latestExport.status === 'done' && latestExport.savedTo && (
                      <p>Saved to {latestExport.savedTo}</p>
                    )}
                  </div>
                )}
                <button
                  className="primary-button full export-start"
                  disabled={
                    !duration ||
                    !state.ffmpegAvailable ||
                    (exportPreset === 'mp4' &&
                      videoBitrate !== '' &&
                      (!Number.isFinite(Number(videoBitrate)) ||
                        Number(videoBitrate) < 0.1 ||
                        Number(videoBitrate) > 200)) ||
                    choosingExport ||
                    activeJobs.some((j) => j.kind === 'export')
                  }
                  onClick={async () => {
                    setChoosingExport(true);
                    try {
                      const destination = canChooseExport
                        ? (exportDestination ?? (await chooseExportLocation()))
                        : null;
                      if (canChooseExport && !destination) return;
                      await request('/api/export', {
                        preset: exportPreset,
                        resolution: exportResolution,
                        fps: exportFps,
                        quality: exportQuality,
                        ...(p.inPoint != null ? { startTime: p.inPoint } : {}),
                        ...(p.outPoint != null ? { endTime: p.outPoint } : {}),
                        ...(exportPreset === 'mp4'
                          ? {
                              bitratePreset,
                              ...(videoBitrate
                                ? { videoBitrate: Math.round(Number(videoBitrate) * 1_000_000) }
                                : {}),
                            }
                          : {}),
                        ...(destination ? { destinationId: destination.id } : {}),
                      });
                      setExportDestination(null);
                      setToast('Export started. You can keep editing.');
                    } catch (err) {
                      fail(err);
                    } finally {
                      setChoosingExport(false);
                    }
                  }}
                >
                  <ArrowUpFromLine size={16} />
                  {exportPreset === 'wav' ? 'Export audio' : 'Export video'}
                </button>
                <p className="modal-footnote">
                  Exports run in the background. Your current edit is saved.
                </p>
              </>
            )}
            {modal === 'connection' && (
              <>
                <div className="modal-icon">
                  <Sparkles size={23} />
                </div>
                <h2 id="modal-title">A creative copilot.</h2>
                <p className="modal-description">
                  Connect an MCP-compatible assistant to edit this project with natural language.
                  Every edit appears here and supports undo.
                </p>
                <div className="connection-status">
                  <span className={`connection-dot ${state.mcp.connected ? 'connected' : ''}`} />
                  <strong>
                    {state.mcp.connected
                      ? `${state.mcp.lastClient ?? 'Assistant'} connected`
                      : 'Ready for a connection'}
                  </strong>
                  <span>LOCAL MCP</span>
                </div>
                {connection ? (
                  <>
                    <label className="connection-field">
                      <span>Server URL · Streamable HTTP</span>
                      <div>
                        <input readOnly value={connection.endpoint} aria-label="MCP server URL" />
                        <button
                          title="Copy server URL"
                          onClick={() => void copy(connection.endpoint)}
                        >
                          <Copy size={14} />
                        </button>
                      </div>
                    </label>
                    <label className="connection-field">
                      <span>Bearer token</span>
                      <div>
                        <input
                          readOnly
                          type={showToken ? 'text' : 'password'}
                          value={connection.token}
                          aria-label="MCP bearer token"
                        />
                        <button onClick={() => setShowToken((v) => !v)}>
                          {showToken ? 'Hide' : 'Show'}
                        </button>
                        <button
                          title="Copy bearer token"
                          onClick={() => void copy(connection.token)}
                        >
                          <Copy size={14} />
                        </button>
                      </div>
                    </label>
                    <div className="connection-scope">
                      <CheckCheck size={17} />
                      <span>
                        <strong>Your projects, your controls.</strong>
                        <small>
                          The assistant can edit separate registered projects by project ID. Imports
                          and exports use the open editor. Original media is preserved.
                        </small>
                      </span>
                    </div>
                    <button
                      className="primary-button full"
                      onClick={() =>
                        void copy(
                          JSON.stringify(
                            {
                              mcpServers: {
                                opencutstudio: {
                                  type: 'http',
                                  url: connection.endpoint,
                                  headers: { Authorization: `Bearer ${connection.token}` },
                                },
                              },
                            },
                            null,
                            2
                          )
                        )
                      }
                    >
                      {copied ? <Check size={15} /> : <Copy size={15} />}{' '}
                      {copied ? 'Copied' : 'Copy connection configuration'}
                    </button>
                    <details className="connection-details">
                      <summary>Approved media folders & setup</summary>
                      <p>
                        Add the server URL and bearer token in your assistant’s MCP settings. The
                        format of client configuration may vary.
                      </p>
                      {connection.approvedRoots.map((root) => (
                        <code key={root}>{root}</code>
                      ))}
                      <p>
                        To approve another folder, set VIDEO_EDITOR_ALLOWED_MEDIA_DIRS and restart
                        the backend.
                      </p>
                    </details>
                  </>
                ) : (
                  <LoaderCircle className="spin" />
                )}
              </>
            )}
            {modal === 'shortcuts' && (
              <>
                <div className="modal-icon">
                  <Keyboard size={23} />
                </div>
                <h2 id="modal-title">Stay in the flow.</h2>
                <p className="modal-description">A few shortcuts for a faster edit.</p>
                <div className="shortcut-list">
                  {[
                    ['Play / pause', 'Space'],
                    ['Shuttle reverse / pause / forward', 'J / K / L'],
                    ['Previous / next frame', '← / →'],
                    ['Jump 10 frames', 'Shift + ← / →'],
                    ['Split selected clip', 'S'],
                    ['Delete selected clip(s)', 'Delete'],
                    ['Ripple delete (close gap)', 'Shift + Delete'],
                    ['Copy / Paste clips', 'Ctrl + C / V'],
                    ['Duplicate clip', 'Ctrl + D'],
                    ['Add marker at playhead', 'M'],
                    ['Set In / Out range (clear: Alt+X)', 'I / O'],
                    ['Undo', 'Ctrl + Z'],
                    ['Redo', 'Ctrl + Shift + Z'],
                    ['Save project', 'Ctrl + S'],
                    ['Open project', 'Ctrl + O'],
                    ['Import media', 'Ctrl + I'],
                    ['Focus aspect ratio selector', 'Alt / Option + R'],
                    ['Toggle snapping', 'N'],
                  ].map(([label, key]) => (
                    <div key={label}>
                      <span>{label}</span>
                      <kbd>{key}</kbd>
                    </div>
                  ))}
                </div>
                <p className="modal-footnote">
                  On macOS, use ⌘ in place of Ctrl. Resize panels by dragging their dividers.
                </p>
              </>
            )}
            {modal === 'jobs' && (
              <>
                <div className="modal-icon">
                  <ListVideo size={23} />
                </div>
                <h2 id="modal-title">Behind the scenes.</h2>
                <p className="modal-description">
                  Your imports, exports, and audio analysis, working in the background.
                </p>
                <div className="job-list">
                  {state.jobs.length ? (
                    [...state.jobs].reverse().map((j) => (
                      <div className="job-row" key={j.id}>
                        <div className="job-icon">
                          {j.status === 'running' ? (
                            <LoaderCircle className="spin" size={18} />
                          ) : j.kind === 'import' ? (
                            <Upload size={18} />
                          ) : (
                            <ArrowUpFromLine size={18} />
                          )}
                        </div>
                        <div className="job-info">
                          <strong>{j.name}</strong>
                          <span>
                            {j.status} · {Math.round(j.progress)}%{j.error && ` · ${j.error}`}
                          </span>
                          {j.stage && <span>{j.stage}</span>}
                          {j.processing && <span>{processingLabel(j.processing)}</span>}
                          {j.processing?.fallback.map((reason, i) => (
                            <span key={i}>Fallback: {reason}</span>
                          ))}
                          {j.status === 'running' && <progress value={j.progress} max={100} />}
                        </div>
                        {j.status === 'done' && j.kind === 'export' ? (
                          <a
                            className="icon-button"
                            title="Download export"
                            href={`/exports/${j.result}`}
                            download
                          >
                            <Download size={16} />
                          </a>
                        ) : j.status === 'done' &&
                          j.kind === 'import' &&
                          j.savedTo &&
                          p.media.some((m) => m.id === j.result) ? (
                          <a
                            className="icon-button"
                            title="Download edited audio"
                            href={mediaUrl(p.media.find((m) => m.id === j.result)?.file)}
                            download={j.name}
                          >
                            <Download size={16} />
                          </a>
                        ) : j.status === 'queued' || j.status === 'running' ? (
                          <button
                            aria-label={`Cancel ${j.name}`}
                            onClick={() => action(`/api/jobs/${j.id}/cancel`, {})}
                          >
                            <X size={15} />
                          </button>
                        ) : (
                          <Check size={15} />
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="jobs-empty">
                      <CheckCheck size={25} />
                      <p>All quiet. Import media or export your video to start a job.</p>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
