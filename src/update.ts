import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const OFFICIAL_ORIGIN = /^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)Wong-Zhen-Yi\/Rubicon(?:\.git)?\/?$/i;
const UPSTREAM = 'refs/remotes/origin/Main';
const GIT_TIMEOUT_MS = 8_000;
const UPDATE_INTERVAL_MS = 60_000;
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

async function officialCheckout(git: Git) {
  // Skip ZIP installs, including copies placed inside somebody else's Git repository.
  if (await git(['rev-parse', '--show-prefix']) !== '') return false;
  // --get-all can list several push/fetch URLs; any official one is enough.
  const urls = (await git(['config', '--get-all', 'remote.origin.url'])).split(/\r?\n/).filter(Boolean);
  return urls.some((url) => OFFICIAL_ORIGIN.test(url));
}

async function canUpdate(git: Git) {
  return await officialCheckout(git) &&
    await git(['symbolic-ref', '--quiet', 'HEAD']) === 'refs/heads/Main' &&
    await git(['rev-parse', '--symbolic-full-name', '@{upstream}']) === UPSTREAM &&
    await git(['status', '--porcelain=v1', '--untracked-files=no']) === '';
}

const fetchUpdates = (git: Git) =>
  git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/Main:${UPSTREAM}`]);

const fastForward = (git: Git, commit: string) =>
  git(['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', commit], 0);

export async function updateCheckout(root: string): Promise<'updated' | 'skipped' | 'unavailable'> {
  const git = checkoutGit(root);

  try {
    if (!(await canUpdate(git))) return 'skipped';
  } catch {
    return 'skipped'; // Git is optional, and local branches may have no upstream.
  }

  try {
    await fetchUpdates(git);
    const head = await git(['rev-parse', 'HEAD']);
    const latest = await git(['rev-parse', UPSTREAM]);
    if (head === latest || await git(['merge-base', head, latest]) !== head) return 'skipped';

    // Recheck local changes made during the fetch. Git also protects files that collide with incoming files.
    if (!(await canUpdate(git))) return 'skipped';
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
    if (await officialCheckout(git)) return await git(['rev-parse', 'HEAD']);
  } catch {
    // Git is optional.
  }
}

export function watchForUpdates(runningCommit: string, isIdle: () => boolean, restart: () => void) {
  const git = checkoutGit(root);
  const seconds = Number(process.env.RUBICON_UPDATE_INTERVAL_SECONDS);
  const interval = Number.isInteger(seconds) && seconds > 0 && seconds <= 86400 ? seconds * 1000 : UPDATE_INTERVAL_MS;
  let nextFetch = 0;
  let fetchedCommit: string | undefined;
  let failedCommit: string | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout;

  async function check() {
    try {
      if (Date.now() >= nextFetch) {
        nextFetch = Date.now() + interval;
        if (await canUpdate(git) && !stopped) {
          await fetchUpdates(git);
          fetchedCommit = await git(['rev-parse', UPSTREAM]);
          // Retry a commit that failed to fast-forward earlier (locks, antivirus, brief IO errors).
          failedCommit = undefined;
        }
      }
      if (stopped || !isIdle()) return;

      const head = await git(['rev-parse', 'HEAD']);
      const latest = await git(['rev-parse', UPSTREAM]);
      if (latest === runningCommit) return;
      // A user's own fast-forward pull can also be picked up while Rubicon is running.
      if (head !== latest && (head !== runningCommit || latest !== fetchedCommit || latest === failedCommit)) return;
      if (!(await canUpdate(git)) || await git(['merge-base', runningCommit, latest]) !== runningCommit) return;
      if (await git(['rev-parse', 'HEAD']) !== head || stopped || !isIdle()) return;

      if (head !== latest) {
        try {
          await fastForward(git, latest);
        } catch {
          failedCommit = latest;
          console.warn(`Rubicon could not install update ${latest.slice(0, 7)}.`);
          return;
        }
      }

      // A client could have started playback while Git was writing the checkout.
      if (stopped || !isIdle()) return;
      console.log(`Rubicon is restarting to use commit ${latest.slice(0, 7)}.`);
      restart();
    } catch {
      // Leave the server online on missing upstreams and failed fetches. Git output can contain local paths.
    } finally {
      if (!stopped) timer = setTimeout(check, Math.min(interval, IDLE_CHECK_MS)).unref();
    }
  }

  timer = setTimeout(check, 0).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function updateOnStartup(): Promise<void> {
  if (!autoUpdatesEnabled()) return;
  const result = await updateCheckout(root);
  if (result === 'updated') console.log('Rubicon updated to the latest commit.');
  if (result === 'unavailable') console.warn('Rubicon could not update. Starting with the installed files.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await updateOnStartup();
}
