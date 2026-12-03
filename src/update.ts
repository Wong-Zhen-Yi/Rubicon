import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const OFFICIAL_ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)Wong-Zhen-Yi\/Rubicon(?:\.git)?$/i;
const UPSTREAM = 'refs/remotes/origin/master';
const FETCH_TIMEOUT_MS = 8_000;

export async function updateCheckout(root: string): Promise<'updated' | 'skipped' | 'unavailable'> {
  // Git never needs the Windows tray control secret. Disable interactive credential prompts at startup.
  const { RUBICON_CONTROL_TOKEN: _controlToken, ...env } = process.env;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';

  const git = async (args: string[], timeout?: number) => {
    const { stdout } = await exec('git', args, { cwd: root, env, timeout, windowsHide: true });
    return stdout.trim();
  };

  const canUpdate = async () =>
    await git(['symbolic-ref', '--quiet', 'HEAD']) === 'refs/heads/master' &&
    await git(['rev-parse', '--symbolic-full-name', '@{upstream}']) === UPSTREAM &&
    await git(['status', '--porcelain=v1', '--untracked-files=no']) === '';

  try {
    // Ignore ZIP installs, including copies placed inside somebody else's Git repository.
    if (await git(['rev-parse', '--show-prefix']) !== '') return 'skipped';
    const origin = await git(['config', '--get-all', 'remote.origin.url']);
    if (!OFFICIAL_ORIGIN.test(origin) || !(await canUpdate())) return 'skipped';
  } catch {
    return 'skipped'; // Git is optional, and local branches may have no upstream.
  }

  try {
    await git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/master:${UPSTREAM}`], FETCH_TIMEOUT_MS);
    const head = await git(['rev-parse', 'HEAD']);
    const latest = await git(['rev-parse', UPSTREAM]);
    if (head === latest || await git(['merge-base', head, latest]) !== head) return 'skipped';

    // Recheck local changes made during the fetch. Git also protects files that collide with incoming files.
    if (!(await canUpdate())) return 'skipped';
    await git(['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', latest]);
    return 'updated';
  } catch {
    // Do not log Git output, which can mention local file paths.
    return 'unavailable';
  }
}

export async function updateOnStartup(): Promise<void> {
  if (process.env.RUBICON_AUTO_UPDATE === '0' || process.argv.includes('--no-update')) return;
  const result = await updateCheckout(fileURLToPath(new URL('..', import.meta.url)));
  if (result === 'updated') console.log('Rubicon updated to the latest commit.');
  if (result === 'unavailable') console.warn('Rubicon could not update. Starting with the installed files.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await updateOnStartup();
}
