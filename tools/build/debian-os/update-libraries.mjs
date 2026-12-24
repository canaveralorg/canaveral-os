import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Read ELF headers without running the image's loader or any target code.
// If the host cannot inspect a binary, leave its package for manual review.
function dependencies(path, format) {
  const { status, stdout } = spawnSync('objdump', ['-p', path],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (status !== 0 || !stdout.split('\n').some(line => line.endsWith('file format ' + format))) return null;
  return [...stdout.matchAll(/^[ \t]*NEEDED[ \t]+(lib[\w+.-]+\.so(?:\.\d+)*)[ \t]*$/gm)].map(match => match[1]);
}

// URL-to-partition updates start systemd-pull as a separate process.
// Trace the helper on the measured root. These are declared dependencies.
// The runtime loader may choose a different provider for a shared library.
export function explainUpdateLibraries(root, { architecture, rootAllowlist }, packages) {
  if (!['arm64', 'amd64'].includes(architecture)) return;
  const [triplet, format] = architecture === 'arm64' ? ['aarch64', 'elf64-littleaarch64']
    : ['x86_64', 'elf64-x86-64'];
  const lib = '/usr/lib/' + triplet + '-linux-gnu/';
  const helper = '/usr/lib/systemd/systemd-pull';
  const updater = '/usr/lib/systemd/systemd-sysupdate';
  const files = new Map(rootAllowlist.map(file => [file.path, file]));
  const owners = new Map();
  for (const pkg of packages) {
    if (pkg.architecture === architecture) {
      for (const path of pkg.paths ?? []) owners.set(path, pkg);
    }
  }
  if (owners.get(helper)?.name !== 'systemd-container' || owners.get(helper) !== owners.get(updater) ||
      !files.get(helper)?.executable || !files.get(updater)?.executable) return;

  const pending = [{ path: helper, chain: 'systemd-pull' }];
  const seen = new Set();
  for (const { path, chain } of pending) {
    const pkg = owners.get(path);
    if (!pkg) continue;
    // Debian version links stay inside one library directory. Resolve
    // only within the inventory and require the same unique path owner.
    let entry = files.get(path);
    if (entry?.type === 'symlink' && /^lib[\w+.-]+\.so(?:\.\d+)*$/.test(entry.target)) {
      entry = files.get(lib + entry.target);
    }
    if (entry?.type !== 'file' || owners.get(entry.path) !== pkg || seen.has(entry.path)) continue;
    seen.add(entry.path);
    const needed = dependencies(join(root, entry.path), format);
    if (!needed) continue;
    if (pkg.need === 'review') {
      pkg.need = 'update';
      pkg.reason = 'URL updates use ' + chain;
    }
    for (const name of needed) pending.push({ path: lib + name, chain: chain + ' → ' + name });
  }
}
