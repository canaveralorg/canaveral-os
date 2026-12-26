import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

// Candidate packages that contribute to the installed system. The first
// package capture exposes transitive packages that still need a disposition.
const packageReasons = new Map(Object.entries({
  'base-files': ['start', 'Debian filesystem layout and distribution metadata'],
  'libc6': ['start', 'Shared C library for Debian system binaries'],
  'systemd': ['start', 'PID 1, networkd, and service supervision'],
  'systemd-boot': ['update', 'UEFI boot entries, trial boot counting, and fallback'],
  'systemd-boot-efi': ['start', 'UEFI boot loader and unified kernel image stubs'],
  'systemd-container': ['update', 'Debian Trixie supplies systemd-sysupdate here for A/B root and boot updates'],
  udev: ['start', 'Device discovery and module autoloading'],
  kmod: ['start', 'Module loading for the boot disk and node hardware'],
  dbus: ['run', 'System bus for daemon and service-manager interactions'],
  'ca-certificates': ['run', 'System TLS roots for registry and update downloads'],
  openssl: ['build', 'Debian ca-certificates uses openssl to prepare the system CA store'],
  'systemd-resolved': ['run', 'Publish link DNS servers for registry lookups on a read-only root'],
  'systemd-sysext': ['install-runtimes', 'Activates system extension images'],
}));

function packageReason(name) {
  if (/^linux-image-(?:amd64|arm64|[0-9][a-z0-9.+~-]*-(?:amd64|arm64))$/.test(name)) {
    return ['start', 'Debian kernel and its matching modules'];
  }
  if (/^(?:initramfs-tools(?:-core|-bin)?|systemd-ukify)$/.test(name)) {
    return ['build', 'Assemble the initrd or UKI on the builder'];
  }
  if (/^(?:apt(?:-utils)?|dpkg|openssh-(?:server|client|sftp-server)|(?:ba|da)sh|perl(?:-base)?|containerd|runc|qemu(?:-.+)?)$/.test(name)) {
    return ['remove', 'Shell, package, SSH, interpreter, or runtime tooling outside the shipped core'];
  }
  return packageReasons.get(name) ?? ['review', 'Identify the retained files and the core capability that needs them'];
}

// Order matters: select common hardware before the corresponding pack.
const driverRules = [
  [/^(?:drivers\/net\/wireless|net\/(?:wireless|mac80211))\//, 'wifi', 'Wi-Fi NICs and wireless protocol support'],
  [/^(?:drivers\/net\/(?:can|hamradio)|net\/can)\//, 'excluded', 'Fieldbus and amateur radio do not carry the node network'],
  [/^drivers\/gpu\//, 'excluded', 'GPU drivers belong in runtime add-ons'],
  // The ESP uses VFAT defaults. Linux requests the code page and charset
  // at mount time, so they are absent from the hard module dependencies.
  [/^fs\/(?:fat\/(?:fat|vfat)|nls\/nls_(?:base|cp437|ascii))$/, 'core', 'Mount the EFI system partition for boot image updates'],
  [/^fs\/efivarfs\/efivarfs$/, 'core', 'Read the EFI boot count variable to bless a successful update'],
  [/^drivers\/pci\/controller\/vmd$/, 'core', 'Discover NVMe boot disks behind Intel VMD'],
  [/^drivers\/virtio\/virtio(?:_ring|_pci(?:_modern_dev|_legacy_dev)?)?$/, 'core', 'Provide PCI transport for the virtual boot disk and wired network'],
  [/^drivers\/net\/(?:virtio_net|ethernet\/intel\/(?:e1000\/e1000|e1000e\/e1000e|igb\/igb|igc\/igc)|ethernet\/realtek\/r8169)$/, 'core', 'Common wired or virtual node network'],
  [/^(?:drivers\/net|net)\//, 'network', 'Additional network devices and protocol modules'],
  [/^(?:drivers\/(?:ata\/(?:ahci|libahci|libata)|nvme\/host\/(?:nvme|nvme-core)|block\/virtio_blk|scsi\/(?:sd_mod|scsi_mod|scsi_common|virtio_scsi)|usb\/storage\/(?:usb-storage|uas)|usb\/host\/(?:xhci-hcd|xhci-pci|xhci-plat-hcd))|fs\/(?:erofs\/erofs|ext4\/ext4|jbd2\/jbd2|mbcache))$/, 'core', 'Common UEFI boot and state storage or its filesystems'],
  [/^(?:drivers\/(?:ata|nvme|scsi|block|ufs|mmc|md|mtd|usb\/(?:storage|host))|fs)\//, 'storage', 'Additional storage controllers, media, or filesystems'],
];

const moduleSuffix = /\.ko(?:\.(?:xz|zst|gz))?$/;
const modulePath = /^\/(?:usr\/)?lib\/modules\/([^/]+)\/(.+)$/;
const duplicateKernel = /^\/(?:usr\/)?lib\/modules\/[^/]+\/(?:vmlinuz|vmlinux|Image)(?:\.(?:gz|xz|zst))?$/;

function driverGroup(path) {
  const name = path.replace(/^kernel\//, '').replace(moduleSuffix, '');
  const [, group, reason] = driverRules.find(([pattern]) => pattern.test(name)) ??
    [null, 'review', 'Check hardware ownership and dependencies before selecting a destination'];
  return { group, reason };
}

const normalize = name => name.replaceAll('-', '_');

function append(index, key, value) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

// A softdep can name a driver (r8169 requests realtek) or an alias
// (ext4 requests crypto-crc32c). Resolve both against the staged kernel.
function reviewSoftDependencies(drivers, hard, requests, aliases) {
  if (!requests.length) return [];
  const names = new Map();
  const needed = new Set(hard.map(({ release, dependency }) => `${release}/${dependency}`));
  for (const { release, module, group } of drivers) {
    const name = normalize(module.split('/').at(-1).replace(moduleSuffix, ''));
    append(names, `${release}/${name}`, { module, group });
    if (group === 'core') needed.add(`${release}/${module}`);
  }
  const review = [];
  for (const { release, owner, request } of requests) {
    for (const { module } of names.get(`${release}/${normalize(owner)}`) ?? []) {
      if (!needed.has(`${release}/${module}`)) continue;
      // Only exact aliases and module names are known here. An empty
      // provider list leaves the request visible for manual review.
      const candidates = new Set([normalize(request), ...(aliases.get(`${release}/${request}`) ?? [])]);
      const providers = [...candidates].flatMap(name => names.get(`${release}/${name}`) ?? []);
      review.push({ release, module, request, providers });
    }
  }
  return review;
}

export function rootEntries(root) {
  const entries = [];
  function walk(directory, relative) {
    for (const name of readdirSync(directory).sort()) {
      const file = join(directory, name);
      const path = `${relative}/${name}`;
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) entries.push({ path, type: 'symlink', target: readlinkSync(file) });
      else if (stat.isFile()) entries.push({ path, type: 'file', executable: Boolean(stat.mode & 0o111), bytes: stat.size });
      else if (stat.isDirectory()) {
        entries.push({ path, type: 'directory' });
        walk(file, path);
      } else throw new Error(`Unsupported filesystem entry: ${path}`);
    }
  }
  walk(root, '');
  return entries;
}

// The immutable root loses dpkg's database. Capture the paths while both
// the package lists and the staged tree are still available. A list is
// evidence about paths, never a set of instructions to read those files.
function capturePackagePaths(root, entries, packages) {
  const tree = new Map(entries.map(entry => [entry.path, entry]));
  const names = new Map();
  for (const { name } of packages) names.set(name, (names.get(name) ?? 0) + 1);
  for (const pkg of packages) {
    const stem = `/var/lib/dpkg/info/${pkg.name}`;
    const list = tree.get(`${stem}:${pkg.architecture}.list`) ??
      (names.get(pkg.name) === 1 ? tree.get(`${stem}.list`) : undefined);
    if (!list) {
      pkg.stagedPaths = null;
      continue;
    }
    if (list.type !== 'file') throw new Error(`Expected a regular dpkg file list: ${list.path}`);
    const paths = new Set();
    for (let path of readFileSync(join(root, list.path.slice(1)), 'utf8').split('\n')) {
      // Older lists still use /lib or /bin on a merged /usr tree. Only
      // translate an actual top-level alias recorded in this staging root.
      const prefix = /^\/(bin|sbin|lib(?:32|64|x32)?)\//.exec(path)?.[1];
      if (prefix) {
        const target = tree.get(`/${prefix}`)?.target;
        if (target === `usr/${prefix}` || target === `/usr/${prefix}`) path = `/usr${path}`;
      }
      const entry = tree.get(path);
      if (entry && entry.type !== 'directory') paths.add(path);
    }
    pkg.stagedPaths = [...paths].sort();
  }
}

export function readInventory(root) {
  const entries = rootEntries(root);
  if (!entries.some(entry => entry.path === '/var/lib/dpkg/status' && entry.type === 'file')) {
    throw new Error('Expected a regular dpkg status file');
  }
  const status = readFileSync(join(root, 'var/lib/dpkg/status'), 'utf8');
  // Debian control continuation lines start with whitespace. Only top-level
  // fields are relevant here, and removed packages can retain status records.
  const packages = status.trim().split(/\n(?:\s*\n)+/).flatMap(paragraph => {
    const fields = Object.fromEntries([...paragraph.matchAll(/^(\S+): (.*)$/gm)].map(([, key, value]) => [key, value]));
    if (!fields.Status?.endsWith(' ok installed')) return [];
    if (!fields.Package || !fields.Architecture || !fields.Version) throw new Error('Incomplete installed dpkg record');
    const [need, reason] = packageReason(fields.Package);
    return [{ name: fields.Package, architecture: fields.Architecture, version: fields.Version, need, reason,
      installedKiB: fields['Installed-Size'] === undefined ? null : Number(fields['Installed-Size']) }];
  }).sort((a, b) => a.name.localeCompare(b.name) || a.architecture.localeCompare(b.architecture));
  if (!packages.length) throw new Error('No installed packages in dpkg status');

  capturePackagePaths(root, entries, packages);
  const inventory = readDriverInventory(root, entries);
  if (!inventory.drivers.length) throw new Error('No kernel modules or built-in module index in the root');
  const firmware = entries.filter(({ path, type }) => type !== 'directory' && /^\/(?:usr\/)?lib\/firmware\//.test(path));
  const initrds = entries.filter(({ path, type }) => type !== 'directory' && /^\/boot\/initrd(?:[.-]|$)/.test(path));
  return { packages, ...inventory, firmware, initrds, kernels: kernelCopies(entries) };
}

// Evaluate each pack against the core. Keep a shared helper in every
// candidate set that needs it, without counting it twice in the same set.
// Built-ins are already in the kernel. These are module bytes, not pack sizes.
function driverSets(drivers, edges) {
  const kernels = new Map();
  for (const driver of drivers) {
    if (!kernels.has(driver.release)) kernels.set(driver.release, new Map());
    kernels.get(driver.release).set(driver.module, driver);
  }
  const result = [];
  for (const [release, available] of kernels) {
    const core = new Set();
    for (const group of ['core', 'network', 'storage', 'wifi']) {
      const selected = group === 'core' ? core : new Set();
      for (const driver of available.values()) {
        if (driver.group === group && !driver.builtIn && !core.has(driver.module)) selected.add(driver.module);
      }
      if (!selected.size) continue;
      const issues = [];
      let moduleBytes = 0;
      // Set iteration visits newly added dependencies and terminates on cycles.
      for (const module of selected) {
        const { bytes } = available.get(module);
        moduleBytes = bytes === null || moduleBytes === null ? null : moduleBytes + bytes;
        const dependencies = edges.get(`${release}/${module}`);
        if (!dependencies) {
          issues.push({ module, reason: 'unindexed' });
          continue;
        }
        for (const dependency of dependencies) {
          const target = available.get(dependency);
          if (target?.builtIn || core.has(dependency)) continue;
          if (!target || target.group === 'excluded') {
            issues.push({ module, dependency, reason: target ? 'excluded' : 'missing' });
            continue;
          }
          selected.add(dependency);
        }
      }
      result.push({ release, group, modules: [...selected].sort(), moduleBytes, issues });
    }
  }
  return result;
}

// mkosi may regenerate modules.dep after the staged package capture. Also
// read the final root during measurement, without requiring the dpkg database.
export function readDriverInventory(root, entries) {
  const drivers = [];
  const dependencies = [];
  const requests = [];
  const aliases = new Map();
  for (const entry of entries) {
    const { path, type } = entry;
    const match = modulePath.exec(path);
    if (!match || type === 'directory') continue;
    const [, release, module] = match;
    if (moduleSuffix.test(module)) {
      drivers.push({ release, module, builtIn: false, ...driverGroup(module), bytes: entry.bytes ?? null });
    } else if (['modules.builtin', 'modules.dep', 'modules.softdep', 'modules.alias'].includes(module)) {
      if (type !== 'file') throw new Error(`Expected a regular module index: ${path}`);
      const lines = readFileSync(join(root, path.slice(1)), 'utf8').trim().split('\n').filter(Boolean);
      if (module === 'modules.builtin') {
        for (const builtIn of lines) drivers.push({ release, module: builtIn, builtIn: true, ...driverGroup(builtIn) });
      } else if (module === 'modules.softdep') {
        for (const line of lines) {
          const [kind, owner, ...tokens] = line.split('#')[0].trim().split(/\s+/);
          if (kind !== 'softdep' || !owner) continue;
          for (const request of tokens) {
            if (request !== 'pre:' && request !== 'post:') requests.push({ release, owner, request });
          }
        }
      } else if (module === 'modules.alias') {
        for (const line of lines) {
          const [kind, alias, name] = line.trim().split(/\s+/);
          if (kind !== 'alias' || !alias || !name) continue;
          append(aliases, `${release}/${alias}`, normalize(name));
        }
      } else {
        dependencies.push({ release, lines });
      }
    }
  }
  // Surface crossings for review. A core module cannot use a dependency that
  // disappears into a pack. Soft dependencies are separate from required ones.
  const groups = new Map(drivers.map(({ release, module, group }) => [`${release}/${module}`, group]));
  const edges = new Map();
  const dependencyReview = [];
  for (const { release, lines } of dependencies) {
    for (const line of lines) {
      const [module, list] = line.split(':');
      if (list === undefined) throw new Error(`Malformed modules.dep entry: ${line}`);
      const key = `${release}/${module}`;
      const required = list.trim().split(/\s+/).filter(Boolean);
      if (edges.has(key)) throw new Error(`Duplicate modules.dep entry: ${key}`);
      edges.set(key, required);
      if (groups.get(key) !== 'core') continue;
      for (const dependency of required) {
        const group = groups.get(`${release}/${dependency}`) ?? 'missing';
        if (group !== 'core') dependencyReview.push({ release, module, dependency, group });
      }
    }
  }
  return { drivers, driverSets: driverSets(drivers, edges),
    dependencyIndexes: dependencies.map(({ release }) => release), dependencyReview,
    softDependencyReview: reviewSoftDependencies(drivers, dependencyReview, requests, aliases) };
}

export function rootAllowlist(entries) {
  return entries.map(({ bytes, ...entry }) => entry);
}

// Report path matches only. Replacing a file in place does not prove which
// package supplied its contents. Missing lists differ from zero matches.
export function matchPackagePaths({ architecture, rootAllowlist }, inventory) {
  const packages = inventory?.packages;
  if (!Array.isArray(packages) || !packages.length) throw new Error('Expected a staged package inventory');
  const matches = new Map();
  const owners = new Map();
  for (const { name, architecture: arch, version, need, reason, stagedPaths } of packages) {
    if (![name, arch, version, need, reason].every(value => typeof value === 'string' && value) ||
        (stagedPaths !== null && (!Array.isArray(stagedPaths) ||
          !stagedPaths.every(path => typeof path === 'string' && path.startsWith('/'))))) {
      throw new Error('Expected an inventory with staged package paths');
    }
    const key = `${name}:${arch}`;
    if (matches.has(key)) throw new Error(`Duplicate package: ${key}`);
    matches.set(key, { name, architecture: arch, version, need, reason, paths: stagedPaths === null ? null : [] });
    for (const path of new Set(stagedPaths)) append(owners, path, key);
  }
  if (!packages.some(pkg => pkg.architecture === architecture)) {
    throw new Error(`No staged packages for the measured architecture ${architecture}`);
  }
  const shared = [];
  const unmatched = [];
  for (const { path, type } of rootAllowlist) {
    if (type === 'directory') continue;
    const keys = owners.get(path);
    if (!keys) unmatched.push(path);
    else if (keys.length > 1) shared.push({ path, packages: keys });
    else matches.get(keys[0]).paths.push(path);
  }
  return { packages: [...matches.values()], shared, unmatched };
}

export function kernelCopies(entries) {
  return entries.filter(({ path, type }) => duplicateKernel.test(path) && type !== 'directory');
}
