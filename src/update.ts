import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const OFFICIAL_ORIGIN = /^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)Wong-Zhen-Yi\/Rubicon(?:\.git)?\/?$/i;
const UPSTREAM = 'refs/remotes/origin/Main';
const GIT_TIMEOUT_MS = 8_000;
const UPDATE_INTERVAL_MS = 10 * 60_000;
const IDLE_CHECK_MS = 5_000;

function checkoutGit(root: string) {
  // Git never needs the Windows tray control secret. Disable interactive credential prompts.
  const { RUBICON_CONTROL_TOKEN: _controlToken, ...env } = process.env;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';

  return async (args: string[], timeout = GIT_TIMEOUT_MS) => {
    const { stdout } = await exec('git', args, { cwd: root, env, timeout, windowsHide: true });
    return stdout.trim();
  };
}

type Git = ReturnType<typeof checkoutGit>;

async function officialOrigin(git: Git) {
  // Skip ZIP installs, including copies placed inside somebody else's Git repository.
  if (await git(['rev-parse', '--show-prefix']) !== '') return;
  // An origin can have several URLs. Fetch from the official one explicitly.
  const urls = (await git(['config', '--get-all', 'remote.origin.url'])).split(/\r?\n/).filter(Boolean);
  return urls.find((url) => OFFICIAL_ORIGIN.test(url));
}

async function updateOrigin(git: Git) {
  const origin = await officialOrigin(git);
  if (origin &&
    await git(['symbolic-ref', '--quiet', 'HEAD']) === 'refs/heads/Main' &&
    await git(['rev-parse', '--symbolic-full-name', '@{upstream}']) === UPSTREAM &&
    await git(['status', '--porcelain=v1', '--untracked-files=no']) === '') return origin;
}

const fetchUpdates = (git: Git, origin: string) =>
  git(['fetch', '--no-tags', '--no-recurse-submodules', origin, `+refs/heads/Main:${UPSTREAM}`]);

const fastForward = (git: Git, commit: string) =>
  git(['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', commit], 0);

export async function updateCheckout(root: string): Promise<'updated' | 'skipped' | 'unavailable'> {
  const git = checkoutGit(root);
  let origin: string | undefined;

  try {
    origin = await updateOrigin(git);
    if (!origin) return 'skipped';
  } catch {
    return 'skipped'; // Git is optional, and local branches may have no upstream.
  }

  try {
    await fetchUpdates(git, origin);
    const head = await git(['rev-parse', 'HEAD']);
    const latest = await git(['rev-parse', UPSTREAM]);
    if (head === latest || await git(['merge-base', head, latest]) !== head) return 'skipped';

    // Recheck local changes made during the fetch. Git also protects files that collide with incoming files.
    if (await updateOrigin(git) !== origin) return 'skipped';
    await fastForward(git, latest);
    return 'updated';
  } catch {
    // Do not log Git output, which can mention local file paths.
    return 'unavailable';
  }
}

const root = fileURLToPath(new URL('..', import.meta.url));

export function autoUpdatesEnabled() {
  return process.env.RUBICON_AUTO_UPDATE !== '0' && !process.argv.includes('--no-update') && !process.argv.includes('--live-web');
}

export async function installedCommit() {
  const git = checkoutGit(root);
  try {
    if (await officialOrigin(git)) return await git(['rev-parse', 'HEAD']);
  } catch {
    // Git is optional.
  }
}

type UpdatePhase = 'ready' | 'checking' | 'current' | 'waiting' | 'installing' | 'restarting' | 'blocked' | 'failed';

export function watchForUpdates(runningCommit: string, automatic: () => boolean, isIdle: () => boolean, restart: () => void) {
  const git = checkoutGit(root);
  const seconds = Number(process.env.RUBICON_UPDATE_INTERVAL_SECONDS);
  const interval = Number.isInteger(seconds) && seconds > 0 && seconds <= 86400 ? seconds * 1000 : UPDATE_INTERVAL_MS;
  let nextFetch = 0;
  let phase: UpdatePhase = 'ready';
  let checkedAt: number | null = null;
  let pending: { commit: string; manual: boolean } | undefined;
  let restartCommit: string | undefined;
  let manualCheck = false;
  let working = false;
  let stopped = false;
  let timer: NodeJS.Timeout;

  function schedule(ms: number) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(check, ms).unref();
  }

  async function inspect(manual: boolean) {
    phase = 'checking';
    nextFetch = Date.now() + interval;
    try {
      const origin = await updateOrigin(git).catch(() => undefined);
      if (!origin) {
        pending = undefined;
        phase = 'blocked';
        return;
      }
      if (stopped) return;
      const fetched = await fetchUpdates(git, origin).then(() => true, () => false);
      const head = await git(['rev-parse', 'HEAD']);
      const latest = await git(['rev-parse', UPSTREAM]);
      if (!fetched && (head === runningCommit || head !== latest)) {
        if (pending && manual) pending.manual = true;
        phase = pending ? 'waiting' : 'failed';
        return;
      }
      if (head === runningCommit && latest === runningCommit) {
        pending = undefined;
        phase = 'current';
      } else if ((head !== runningCommit && head !== latest) || await git(['merge-base', runningCommit, latest]) !== runningCommit) {
        pending = undefined;
        phase = 'blocked';
      } else {
        pending = { commit: latest, manual: manual || (pending?.commit === latest && pending.manual) };
        phase = 'waiting';
      }
    } catch {
      // Preserve a previously fetched update through a temporary fetch failure.
      phase = pending ? 'waiting' : 'failed';
    } finally {
      checkedAt = Date.now();
    }
  }

  async function check() {
    working = true;
    const manual = manualCheck;
    manualCheck = false;
    try {
      if (!restartCommit && (manual || (automatic() && Date.now() >= nextFetch))) await inspect(manual);
      if (stopped || !isIdle()) return;

      if (!restartCommit) {
        const update = pending;
        if (!update || (!automatic() && !update.manual)) return;
        const head = await git(['rev-parse', 'HEAD']);
        if (!(await updateOrigin(git)) || (head !== runningCommit && head !== update.commit)
          || await git(['rev-parse', UPSTREAM]) !== update.commit || await git(['rev-parse', 'HEAD']) !== head) {
          pending = undefined;
          phase = 'blocked';
          return;
        }
        if (stopped || !isIdle() || (!automatic() && !update.manual)) return;
        phase = 'installing';
        if (head !== update.commit) await fastForward(git, update.commit);
        restartCommit = update.commit;
        pending = undefined;
      }

      // A client can start playback while Git is writing the checkout.
      if (stopped || !isIdle()) {
        phase = 'waiting';
        return;
      }
      if (await git(['rev-parse', 'HEAD']) !== restartCommit) {
        restartCommit = undefined;
        phase = 'blocked';
        return;
      }
      if (stopped || !isIdle()) return;
      phase = 'restarting';
      console.log(`Rubicon is restarting to use commit ${restartCommit.slice(0, 7)}.`);
      restart();
    } catch {
      // Leave the server online on missing upstreams and failed fetches. Git output can contain local paths.
      pending = undefined;
      phase = 'failed';
    } finally {
      working = false;
      schedule(manualCheck ? 0 : Math.min(interval, IDLE_CHECK_MS));
    }
  }

  schedule(0);
  return {
    runningCommit,
    status() {
      const paused = !automatic() && pending && !pending.manual && phase !== 'checking';
      return { phase: paused ? 'ready' as const : phase, checkedAt, target: paused ? null : restartCommit ?? pending?.commit ?? null };
    },
    checkNow() {
      if (restartCommit) return;
      manualCheck = true;
      phase = 'checking';
      if (!working) schedule(0);
    },
    preferenceChanged() {
      if (automatic()) nextFetch = 0;
      if (!working) schedule(0);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

export type Updater = ReturnType<typeof watchForUpdates>;

export async function updateOnStartup(): Promise<void> {
  if (!autoUpdatesEnabled()) return;
  const result = await updateCheckout(root);
  if (result === 'updated') console.log('Rubicon updated to the latest commit.');
  if (result === 'unavailable') console.warn('Rubicon could not update. Starting with the installed files.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await updateOnStartup();
}
