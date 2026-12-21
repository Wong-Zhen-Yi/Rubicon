// Where a whole-computer photos library looks, and which folders it leaves alone: the system, installed programs,
// caches and Rubicon's own data. Folders are only skipped here; pictures in them are never touched.
import fs from 'node:fs';
import path from 'node:path';
import { systemLocations } from './storage.ts';

/** Filesystems that hold people's files. Everything else in /proc/self/mounts (proc, tmpfs, overlay...) is skipped. */
const REAL_FILESYSTEMS = new Set([
  'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'bcachefs', 'jfs', 'reiserfs', 'vfat', 'exfat', 'ntfs', 'ntfs3',
  'fuseblk', 'hfsplus', 'apfs', 'nfs', 'nfs4', 'cifs', 'smb3', '9p', 'virtiofs',
]);

/** Top-level folders of a Linux or macOS system that hold no one's pictures. */
const UNIX_SYSTEM = new Set([
  'proc', 'sys', 'dev', 'run', 'tmp', 'var', 'usr', 'lib', 'lib32', 'lib64', 'libx32', 'bin', 'sbin', 'etc', 'boot',
  'snap', 'opt', 'nix', 'lost+found', 'efi', 'cdrom', 'system', 'applications', 'private', 'cores', 'library',
]);

/** Top-level folders of a Windows drive that hold no one's pictures. */
const WINDOWS_SYSTEM = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery', 'perflogs', 'windows.old',
  '$windows.~bt', '$windows.~ws', '$winreagent', '$sysreset', 'msocache', 'intel', 'amd', 'nvidia', 'config.msi',
  'onedrivetemp', 'drivers', 'xboxgames',
]);

/** Folder names skipped at any depth: program data, package caches and game files. */
const ANYWHERE = new Set(['node_modules', 'site-packages', 'dist-packages', '__pycache__', 'steamapps', 'bower_components']);
const WINDOWS_ANYWHERE = new Set(['appdata', '$recycle.bin', 'system volume information']);
const MAC_ANYWHERE = new Set(['library']);

/** Every place a whole-computer library walks: each drive on Windows, the system disk and other mounted disks elsewhere. */
export async function computerRoots(platform = process.platform): Promise<string[]> {
  if (platform === 'win32') return (await systemLocations()).map((l) => l.path);
  if (platform === 'darwin') {
    const volumes = await fs.promises.readdir('/Volumes', { withFileTypes: true }).catch(() => []);
    // /Volumes/Macintosh HD is a link back to /, so only real folders count.
    return ['/Users', ...volumes.filter((v) => v.isDirectory()).map((v) => path.join('/Volumes', v.name))];
  }
  return rootsFromMounts(await fs.promises.readFile('/proc/self/mounts', 'utf8').catch(() => ''));
}

/** `/` and each disk in a Linux mount table that isn't part of the system. */
export function rootsFromMounts(mounts: string) {
  const roots = ['/'];
  for (const line of mounts.split('\n')) {
    const [, where, type] = line.split(' ');
    if (!where || !REAL_FILESYSTEMS.has(type)) continue;
    const mount = where.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    const top = mount.split('/')[1]?.toLowerCase();
    if (mount === '/' || roots.includes(mount)) continue;
    // A disk mounted under a system folder (/boot/efi, /var/lib/docker...) is part of the system.
    if (top && UNIX_SYSTEM.has(top) && !mount.startsWith('/run/media/')) continue;
    roots.push(mount);
  }
  return roots;
}

/** Decides which folders a whole-computer walk enters. `avoid` is Rubicon's data folder and the video libraries. */
export function computerFolderFilter(avoid: string[], platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const fold = (p: string) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
  const avoided = avoid.map((p) => fold(paths.resolve(p)));
  return (dir: string, name: string) => {
    const lower = name.toLowerCase();
    if (ANYWHERE.has(lower)) return false;
    if (platform === 'win32' && WINDOWS_ANYWHERE.has(lower)) return false;
    if (platform === 'darwin' && (MAC_ANYWHERE.has(lower) || lower.endsWith('.app') || lower.endsWith('.photoslibrary'))) return false;
    const parent = paths.resolve(dir);
    if (parent === paths.parse(parent).root && (platform === 'win32' ? WINDOWS_SYSTEM : UNIX_SYSTEM).has(lower)) return false;
    const full = fold(paths.resolve(dir, name));
    return !avoided.some((a) => full === a || full.startsWith(a.endsWith(paths.sep) ? a : a + paths.sep));
  };
}
