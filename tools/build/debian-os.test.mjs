import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';
import { measureErofs, measureUki, validateImage } from './debian-os/image.mjs';
import { matchPackagePaths, readInventory, rootAllowlist, rootEntries } from './debian-os/inventory.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'debian-os-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function write(name, data = '', mode = 0o644) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
    return path;
  }
  return { dir, write };
}

function rootSlot() {
  const raw = Buffer.alloc(32768);
  raw.writeUInt32LE(0xe0f5e1e2, 1024);
  raw[1036] = 12;
  raw.writeUInt32LE(3, 1060);
  return raw;
}

function bootFile(machine, initrd = Buffer.from('fixture')) {
  const initrdRawBytes = Math.ceil(initrd.length / 256) * 256;
  const uki = Buffer.alloc(768 + initrdRawBytes);
  uki.write('MZ');
  uki.writeUInt32LE(64, 60);
  uki.writeUInt32LE(0x4550, 64);
  uki.writeUInt16LE(machine, 68);
  uki.writeUInt16LE(2, 70);
  uki.writeUInt16LE(240, 84);
  uki.writeUInt16LE(0x20b, 88);
  uki.writeUInt16LE(10, 156);
  for (const [index, name, size, rawSize, offset] of [
    [0, '.linux', 13, 256, 512], [1, '.initrd', initrd.length, initrdRawBytes, 768],
  ]) {
    const entry = 328 + index * 40;
    uki.write(name, entry);
    uki.writeUInt32LE(size, entry + 8);
    uki.writeUInt32LE(rawSize, entry + 16);
    uki.writeUInt32LE(offset, entry + 20);
  }
  initrd.copy(uki, 768);
  return uki;
}

function pad4(bytes) {
  return Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4)]);
}

function cpio(files) {
  return Buffer.concat([...files, ['TRAILER!!!', Buffer.alloc(0)]].flatMap(([path, data], index) => {
    const name = Buffer.from(`${path}\0`);
    const fields = [index + 1, 0o100644, 0, 0, 1, 0, data.length, 0, 0, 0, 0, name.length, 0];
    const header = Buffer.from(`070701${fields.map(field => field.toString(16).padStart(8, '0')).join('')}`);
    return [pad4(Buffer.concat([header, name])), pad4(data)];
  }));
}

function compress(cpio) {
  return zstdCompressSync(cpio, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
}

function initrdFrame(path, needsPadding) {
  for (let length = 1; length <= 32; length++) {
    const data = Buffer.from('abcdefghijklmnopqrstuvwxyz012345'.slice(0, length));
    const frame = compress(cpio([[path, data]]));
    if ((frame.length % 4 !== 0) === needsPadding) return frame;
  }
  throw new Error('Could not generate an initrd frame with the requested alignment');
}

function packageRecord(name, status = 'install ok installed') {
  return `Package: ${name}\nStatus: ${status}\nArchitecture: arm64\nVersion: 1.0\nInstalled-Size: 24\nDescription: fixture\n Package: continuation text`;
}

test('inventories installed Debian packages, built-ins, packs, firmware and module dependencies', t => {
  const { dir, write } = fixture(t);
  write('var/lib/dpkg/status', [packageRecord('systemd'), packageRecord('systemd-container'),
    packageRecord('ca-certificates'), packageRecord('openssl'), packageRecord('systemd-resolved'),
    packageRecord('containerd'), packageRecord('linux-image-6.12.63+deb13-arm64'),
    packageRecord('initramfs-tools'), packageRecord('apt'), packageRecord('unknown-package'),
    packageRecord('removed-package', 'deinstall ok config-files')].join('\n\n'));
  const modules = 'usr/lib/modules/6.12.63';
  const virtio = 'kernel/drivers/net/virtio_net.ko.xz';
  const dependency = 'kernel/drivers/net/net_failover.ko.xz';
  const files = [virtio, dependency, 'kernel/drivers/net/wireless/intel/iwlwifi/iwlwifi.ko.zst',
    'kernel/drivers/net/ethernet/mellanox/mlx5/core/mlx5_core.ko', 'kernel/drivers/ufs/core/ufshcd-core.ko.gz',
    'kernel/drivers/net/can/vcan.ko'];
  for (const file of files) write(`${modules}/${file}`, 'driver');
  write(`${modules}/modules.builtin`, 'kernel/fs/erofs/erofs.ko\n');
  write(`${modules}/modules.dep`, `${virtio}: ${dependency}\n${dependency}:\n`);
  write(`${modules}/vmlinuz`, 'kernel');
  write('boot/initrd.img-6.12.63', 'generic initrd');
  write('usr/lib/firmware/iwlwifi-fixture.ucode', 'firmware');
  symlinkSync('usr/lib', join(dir, 'lib'));
  const inventory = readInventory(dir);
  assert.deepEqual(Object.fromEntries(inventory.packages.map(({ name, need }) => [name, need])), {
    systemd: 'start', 'systemd-container': 'update', containerd: 'remove',
    'ca-certificates': 'run', openssl: 'build', 'systemd-resolved': 'run',
    'linux-image-6.12.63+deb13-arm64': 'start', 'initramfs-tools': 'build', apt: 'remove', 'unknown-package': 'review',
  });
  assert.match(inventory.packages.find(pkg => pkg.name === 'systemd-container').reason, /systemd-sysupdate/);
  const groups = new Map(inventory.drivers.map(driver => [driver.module, driver.group]));
  assert.deepEqual(files.map(path => groups.get(path)), ['core', 'network', 'wifi', 'network', 'storage', 'excluded']);
  assert.ok(inventory.drivers.some(driver => driver.builtIn && driver.group === 'core'));
  assert.deepEqual(inventory.dependencyReview, [{ release: '6.12.63', module: virtio, dependency, group: 'network' }]);
  assert.equal(inventory.firmware[0].bytes, 8);
  assert.equal(inventory.initrds[0].bytes, 14);
  assert.equal(inventory.kernels[0].bytes, 6);
  assert.equal(inventory.drivers.length, files.length + 1);
});

test('reserves the EFI update filesystem, its default character tables and boot transports for the core', t => {
  const { dir, write } = fixture(t);
  write('var/lib/dpkg/status', packageRecord('systemd'));
  const modules = 'usr/lib/modules/6.12';
  const esp = ['fs/fat/fat', 'fs/fat/vfat', 'fs/nls/nls_ascii', 'fs/nls/nls_cp437', 'fs/efivarfs/efivarfs'];
  const boot = [...esp, 'drivers/pci/controller/vmd'];
  const builtin = ['fs/nls/nls_base', 'drivers/virtio/virtio', 'drivers/virtio/virtio_ring',
    'drivers/virtio/virtio_pci', 'drivers/virtio/virtio_pci_modern_dev', 'drivers/virtio/virtio_pci_legacy_dev'];
  for (const name of [...boot, 'fs/fat/msdos', 'fs/nls/nls_cp850', 'drivers/virtio/virtio_balloon']) {
    write(`${modules}/kernel/${name}.ko.xz`, 'driver');
  }
  write(`${modules}/modules.builtin`, builtin.map(name => `kernel/${name}.ko`).join('\n'));
  const { drivers } = readInventory(dir);
  const core = drivers.filter(d => d.group === 'core');
  assert.deepEqual(core.filter(d => !d.builtIn).map(d => d.module).sort(), boot.map(name => `kernel/${name}.ko.xz`).sort());
  assert.deepEqual(core.filter(d => d.builtIn).map(d => d.module).sort(), builtin.map(name => `kernel/${name}.ko`).sort());
});

test('driver sets include hard dependencies once per pack and never mix kernel releases', t => {
  const { dir, write } = fixture(t);
  write('var/lib/dpkg/status', packageRecord('systemd'));
  const base = 'usr/lib/modules/6.12';
  const boot = 'kernel/drivers/net/virtio_net.ko.xz';
  const failover = 'kernel/drivers/net/net_failover.ko.xz';
  const builtin = 'kernel/drivers/virtio/virtio.ko';
  const mesh = 'kernel/net/batman-adv/batman-adv.ko';
  const wifi = 'kernel/net/wireless/cfg80211.ko.xz';
  const helper = 'kernel/lib/helper.ko.zst';
  const controller = 'kernel/drivers/mmc/core/mmc_core.ko.xz';
  const excluded = 'kernel/drivers/gpu/display.ko';
  const missing = 'kernel/lib/not-here.ko';
  for (const file of [boot, failover, mesh, wifi, helper, controller, excluded]) write(`${base}/${file}`, 'ko');
  write(`${base}/modules.builtin`, builtin);
  write(`${base}/modules.dep`, [
    `${boot}: ${failover} ${builtin}`, `${failover}:`,
    `${mesh}: ${wifi} ${helper} ${failover}`, `${wifi}: ${helper}`, `${helper}: ${wifi}`,
    `${controller}: ${excluded} ${missing}`, `${excluded}:`,
  ].join('\n'));
  write(`usr/lib/modules/6.13/${missing}`, 'different kernel');
  write(`usr/lib/modules/6.13/${controller}`, 'disk');
  const { driverSets } = readInventory(dir);
  const set = (group, release = '6.12') => driverSets.find(s => s.group === group && s.release === release);
  assert.deepEqual(set('core').modules, [boot, failover].sort());
  assert.deepEqual(set('network').modules, [mesh, wifi, helper].sort());
  assert.equal(set('network').moduleBytes, 6);
  assert.deepEqual(set('wifi').modules, [wifi, helper].sort());
  assert.deepEqual(set('wifi').issues, []);
  assert.deepEqual(set('storage').modules, [controller]);
  assert.deepEqual(set('storage').issues, [
    { module: controller, dependency: excluded, reason: 'excluded' },
    { module: controller, dependency: missing, reason: 'missing' },
  ]);
  assert.deepEqual(set('storage', '6.13').issues, [{ module: controller, reason: 'unindexed' }]);
  // A second row must not erase a dependency from the first.
  write(`${base}/modules.dep`, `${mesh}: ${wifi}\n${mesh}:\n`);
  assert.throws(() => readInventory(dir), /Duplicate modules[.]dep entry/);
});

test('reports soft dependencies of core drivers and their helpers in the same kernel release', t => {
  const { dir, write } = fixture(t);
  write('var/lib/dpkg/status', packageRecord('systemd'));
  const modules = 'usr/lib/modules/6.12';
  const nic = 'kernel/drivers/net/ethernet/realtek/r8169.ko.xz';
  const phy = 'kernel/drivers/net/phy/realtek.ko.xz';
  const storage = 'kernel/fs/ext4/ext4.ko.xz';
  const helper = 'kernel/lib/libcrc32c.ko.zst';
  const crc = 'kernel/crypto/crc32c-generic.ko.xz';
  const wifi = 'kernel/drivers/net/wireless/iwlwifi.ko.xz';
  for (const file of [nic, phy, storage, helper, crc, wifi]) write(`${modules}/${file}`, 'driver');
  write(`${modules}/modules.dep`, `${nic}:\n${storage}: ${helper}\n${helper}:\n`);
  write(`${modules}/modules.softdep`, [
    '# Software dependencies', 'softdep r8169 pre: realtek', 'softdep libcrc32c pre: crypto-crc32c post: extra',
    'softdep iwlwifi pre: unrelated', 'softdep ext4 pre: crypto-crc32c',
  ].join('\n'));
  write(`${modules}/modules.alias`, 'alias crypto-crc32c crc32c_generic\nalias crypto-* unrelated\n');
  write('usr/lib/modules/6.13/kernel/extra.ko', 'another kernel');
  write('usr/lib/modules/6.13/modules.alias', 'alias extra realtek\n');
  const { dependencyReview, softDependencyReview } = readInventory(dir);
  assert.deepEqual(dependencyReview, [{ release: '6.12', module: storage, dependency: helper, group: 'review' }]);
  const checksum = [{ module: crc, group: 'review' }];
  assert.deepEqual(softDependencyReview, [
    { release: '6.12', module: nic, request: 'realtek', providers: [{ module: phy, group: 'network' }] },
    { release: '6.12', module: helper, request: 'crypto-crc32c', providers: checksum },
    { release: '6.12', module: helper, request: 'extra', providers: [] },
    { release: '6.12', module: storage, request: 'crypto-crc32c', providers: checksum },
  ]);
});

test('refuses symlinked soft dependency or alias indexes', t => {
  const { dir, write } = fixture(t);
  write('var/lib/dpkg/status', packageRecord('systemd'));
  const modules = 'usr/lib/modules/6.12';
  const file = write(`${modules}/kernel/fs/ext4/ext4.ko`, 'driver');
  symlinkSync(file, join(dir, modules, 'modules.softdep'));
  assert.throws(() => readInventory(dir), /Expected a regular module index: .*modules\.softdep/);
  symlinkSync(file, join(dir, modules, 'modules.alias'));
  assert.throws(() => readInventory(dir), /Expected a regular module index: .*modules\.alias/);
});

test('measures filesystem blocks and both UKI components on arm64 and amd64', t => {
  const { write } = fixture(t);
  assert.deepEqual(measureErofs(write('slot.raw', rootSlot())), { slotBytes: 32768, filesystemBytes: 12288 });
  for (const [machine, architecture] of [[0xaa64, 'arm64'], [0x8664, 'amd64']]) {
    assert.deepEqual(measureUki(write(architecture, bootFile(machine)), data => assert.equal(data.toString(), 'fixture')),
      { architecture, bytes: 1024, kernelBytes: 13, initrdBytes: 7 });
  }
});

test('rejects truncated images, impossible EROFS geometry, and out-of-bounds UKI sections', t => {
  const { write } = fixture(t);
  const raw = rootSlot();
  const uki = bootFile(0xaa64);
  assert.throws(() => measureErofs(write('short', raw.subarray(0, 512))), /Truncated artifact/);
  raw.writeUInt32LE(10, 1060);
  assert.throws(() => measureErofs(write('oversized', raw)), /Invalid EROFS filesystem length/);
  assert.throws(() => measureUki(write('truncated-uki', uki.subarray(0, 1000))), /Invalid .initrd UKI section/);
  uki.writeUInt32LE(512, 388);
  assert.throws(() => measureUki(write('overlapping-uki', uki)), /Overlapping UKI kernel and initrd/);
});

function measureFixture(t) {
  const { dir, write } = fixture(t);
  const root = write('slot.raw', rootSlot());
  const pack = write('wifi.raw', 'pack');
  const binary = write('tree/usr/bin/example', 'example', 0o755);
  write('tree/etc/config', 'config');
  symlinkSync('example', join(dirname(binary), 'alias'));
  const allowlist = rootAllowlist(rootEntries(join(dir, 'tree')));
  // The UKI parser and initrd listing read the fixture bytes directly.
  write('bin/fsck.erofs', `#!/bin/sh
[ "$5" = "$FIXTURE_DIR/slot.raw" ] || exit 3
cp -R "$FIXTURE_DIR/tree" "\${1#--extract=}"
`, 0o755);
  function run(initrd, allowedInitrd, ...args) {
    const boot = bootFile(0xaa64, initrd);
    const uki = write('boot.efi', boot);
    const policy = { architecture: 'arm64', maxCoreBytes: 12288 + boot.length, maxInitrdBytes: initrd.length,
      maxPackBytes: { wifi: 4 }, rootAllowlist: allowlist, initrdAllowlist: allowedInitrd };
    const policyFile = write('policy.json', JSON.stringify(policy));
    return spawnSync(process.execPath, [fileURLToPath(new URL('./debian-os.mjs', import.meta.url)),
      'measure', root, uki, '--pack', `wifi=${pack}`, '--policy', policyFile, ...args],
      { encoding: 'utf8', env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, FIXTURE_DIR: dir } });
  }
  return { write, run };
}

test('measurement uses the final root module index even without dpkg metadata', t => {
  const { write, run } = measureFixture(t);
  const base = 'tree/usr/lib/modules/6.12';
  const driver = 'kernel/drivers/net/wireless/intel/iwlwifi.ko.xz';
  const helper = 'kernel/net/rfkill/rfkill.ko.xz';
  write(`${base}/${driver}`, 'wifi');
  write(`${base}/${helper}`, 'rf');
  write(`${base}/modules.dep`, `${driver}: ${helper}\n${helper}:\n`);
  write('bin/modinfo', `#!/bin/sh
shift
for file do printf 'filename:       %s\\0name=fixture\\0' "$file"; done
`, 0o755);
  const result = run(compress(cpio([['./init', Buffer.from('init')]])), ['init']);
  // The fixture's original policy also has to reject the newly added files.
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Unlisted root path: .*modules[.]dep/);
  const measured = JSON.parse(result.stdout);
  assert.deepEqual(measured.driverSets.find(s => s.group === 'wifi'), {
    release: '6.12', group: 'wifi', modules: [driver, helper], moduleBytes: 6, issues: [],
  });
  assert.deepEqual(measured.packBytes, { wifi: 4 });
  assert.deepEqual(measured.firmwareReview, []);
});

test('measurement ties firmware declarations to each candidate set and kernel without following links', t => {
  const { write, run } = measureFixture(t);
  const wired = 'kernel/drivers/net/ethernet/realtek/r8169.ko.xz';
  const wifi = 'kernel/drivers/net/wireless/fixture.ko.zst';
  const helper = 'kernel/lib/helper.ko';
  const disk = 'kernel/drivers/scsi/fixture_disk.ko';
  const base = 'tree/usr/lib/modules';
  write(`${base}/6.12/${wired}`, 'ethernet');
  write(`${base}/6.12/${wifi}`, 'wifi');
  write(`${base}/6.12/${disk}`, 'storage');
  write(`${base}/6.12/${helper}`, 'support');
  write(`${base}/6.12/kernel/drivers/gpu/excluded.ko`, 'excluded');
  write(`${base}/6.12/modules.dep`, `${wired}:\n${wifi}: ${helper}\n${disk}: ${helper}\n${helper}:\n`);
  write(`${base}/6.13/${wired}`, 'newer');
  write(`${base}/6.13/modules.dep`, `${wired}:\n`);
  write('tree/usr/lib/firmware/rtl/nic.bin', 'realtek');
  write('tree/usr/lib/firmware/6.13/next.bin.zst', 'compressed');
  write('tree/usr/lib/firmware/wifi/match.bin', 'wildcard');
  const path = write('tree/usr/lib/firmware/device.bin', 'shared');
  symlinkSync('/outside/the/image', join(dirname(path), 'alias.bin'));
  write('bin/modinfo', `#!/bin/sh
set -eu
test "$1" = -0
shift
for file do
  printf 'filename:       %s\\0' "$file"
  case "$file" in
    */6.12/*/r8169.ko.xz) printf 'firmware=rtl/nic.bin\\0firmware=rtl/nic.bin\\0' ;;
    */6.13/*/r8169.ko.xz) printf 'firmware=next.bin\\0' ;;
    */fixture.ko.zst) printf 'firmware=wifi/*.bin\\0firmware=alias.bin\\0firmware=device.bin\\0' ;;
    */helper.ko) printf 'firmware=device.bin\\0' ;;
    */fixture_disk.ko) printf 'firmware=missing.bin\\0' ;;
    *) exit 5 ;;
  esac
done
`, 0o755);
  const result = run(compress(cpio([['init', Buffer.from('init')]])), ['init']);
  assert.match(result.stderr, /Unlisted root path/);
  const { firmwareReview } = JSON.parse(result.stdout);
  const requests = (release, group) => firmwareReview.filter(r => r.release === release && r.group === group)
    .map(({ name, modules, matches }) => [name, modules, matches?.map(m => [m.path, m.bytes ?? m.target]) ?? null]);
  assert.deepEqual(requests('6.12', 'core'), [['rtl/nic.bin', [wired], [['/usr/lib/firmware/rtl/nic.bin', 7]]]]);
  assert.deepEqual(requests('6.13', 'core'), [['next.bin', [wired], [['/usr/lib/firmware/6.13/next.bin.zst', 10]]]]);
  assert.deepEqual(requests('6.12', 'wifi'), [
    ['alias.bin', [wifi], [['/usr/lib/firmware/alias.bin', '/outside/the/image']]],
    ['device.bin', [wifi, helper], [['/usr/lib/firmware/device.bin', 6]]],
    ['wifi/*.bin', [wifi], null],
  ]);
  assert.deepEqual(requests('6.12', 'storage'), [
    ['device.bin', [helper], [['/usr/lib/firmware/device.bin', 6]]],
    ['missing.bin', [disk], []],
  ]);
});

test('measurement refuses incomplete module metadata and never inspects a linked module', t => {
  const { write, run } = measureFixture(t);
  const base = 'tree/lib/modules/6.12/kernel/drivers/net';
  const file = write(`${base}/virtio_net.ko`, 'net');
  const initrd = compress(cpio([['init', Buffer.from('init')]]));
  for (const [output, error] of [
    ['filename:       %s', /Incomplete modinfo output/],
    ['filename:       wrong\\0', /Unexpected modinfo filename/],
    ['firmware=wrong.bin\\0', /Malformed modinfo firmware record/],
  ]) {
    write('bin/modinfo', `#!/bin/sh\nprintf '${output}' "$2"\n`, 0o755);
    const result = run(initrd, ['init']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(result.stdout, '');
  }
  symlinkSync('/outside/the/image', join(dirname(file), 'network.ko'));
  const linked = run(initrd, ['init']);
  assert.match(linked.stderr, /Expected one regular module file: .*network\.ko/);
  assert.equal(linked.stdout, '');
});

test('Linux modinfo reads firmware from a real module section without loading it',
  { skip: process.platform !== 'linux' && 'requires the Linux builder' }, t => {
    const { write, run } = measureFixture(t);
    const module = 'kernel/drivers/net/virtio_net.ko';
    const path = write(`tree/usr/lib/modules/6.12/${module}`);
    const compiled = spawnSync('cc', ['-x', 'c', '-c', '-o', path, '-'], {
      input: 'const char fw[] __attribute__((section(".modinfo"))) = "firmware=chip.bin";',
      encoding: 'utf8',
    });
    assert.equal(compiled.status, 0, compiled.stderr);
    const result = run(compress(cpio([['init', Buffer.from('init')]])), ['init']);
    assert.match(result.stderr, /Unlisted root path/);
    assert.deepEqual(JSON.parse(result.stdout).firmwareReview, [
      { release: '6.12', group: 'core', name: 'chip.bin', modules: [module], matches: [] },
    ]);
  });

test('only measured update helper dependencies with unique package paths get an update reason', t => {
  const { write, run } = measureFixture(t);
  const lib = '/usr/lib/aarch64-linux-gnu/';
  const systemd = '/usr/lib/systemd/';
  const pkg = (name, paths, architecture = 'arm64') =>
    ({ name, architecture, version: '1', need: 'review', reason: 'needs evidence', stagedPaths: paths });
  const packages = [
    { ...pkg('systemd-container', [systemd + 'systemd-pull', systemd + 'systemd-sysupdate']), need: 'update' },
    pkg('libcurl4t64', [lib + 'libcurl.so.4', lib + 'libcurl.so.4.8.0']),
    pkg('libnghttp2-14', [lib + 'libnghttp2.so.14']),
    pkg('shared', [lib + 'libshared.so.1']), pkg('also-shared', [lib + 'libshared.so.1']),
    pkg('outside', [lib + 'liboutside.so.1']), pkg('removed', [lib + 'libremoved.so.1']),
    pkg('unused', [lib + 'libunused.so.1']), pkg('foreign', [lib + 'libforeign.so.1'], 'amd64'),
    pkg('wrong-elf', [lib + 'libwrong.so.1']), pkg('unreadable', [lib + 'libunreadable.so.1']),
    pkg('text-file', [lib + 'libtext.so.1']), pkg('truncated', [lib + 'libshort.so.1']),
    { ...pkg('libc6', [lib + 'libc.so.6']), need: 'start', reason: 'core' },
  ];
  const inventory = write('inventory.json', JSON.stringify({ packages }));
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); // ELF64, little-endian
  elf.writeUInt16LE(3, 16); // ET_DYN
  elf.writeUInt16LE(183, 18); // EM_AARCH64
  const pull = write('tree' + systemd + 'systemd-pull', elf, 0o755);
  write('tree' + systemd + 'systemd-sysupdate', elf, 0o755);
  const curl = write('tree' + lib + 'libcurl.so.4.8.0', elf);
  symlinkSync('libcurl.so.4.8.0', join(dirname(curl), 'libcurl.so.4'));
  symlinkSync('/outside', join(dirname(curl), 'liboutside.so.1'));
  for (const name of ['nghttp2.so.14', 'shared.so.1', 'unused.so.1', 'foreign.so.1',
    'wrong.so.1', 'unreadable.so.1', 'c.so.6']) write('tree' + lib + 'lib' + name, elf);
  write('tree' + lib + 'libtext.so.1', 'ordinary text'.repeat(8));
  write('tree' + lib + 'libshort.so.1', elf.subarray(0, 20));
  const skipped = write('unexpected-inspections');
  write('bin/objdump', `#!/bin/sh
[ "$1" = -p ] || exit 1
case "\${2##*/}" in
  libtext.so.1|libshort.so.1) echo "$2" >> "$FIXTURE_DIR/unexpected-inspections" ;;
  libwrong.so.1) echo "$2: file format elf64-x86-64"; exit 0 ;;
esac
echo "$2: file format elf64-littleaarch64"
case "\${2##*/}" in
  systemd-pull)
    for name in curl.so.4 shared.so.1 outside.so.1 removed.so.1 foreign.so.1 wrong.so.1 unreadable.so.1 text.so.1 short.so.1 c.so.6; do
      echo "  NEEDED     lib$name"
    done ;;
  libcurl.so.4.8.0) echo '  NEEDED     libnghttp2.so.14' ;;
  libnghttp2.so.14) echo '  NEEDED     libcurl.so.4' ;;
  libunreadable.so.1) exit 1 ;;
esac
`, 0o755);
  function measure() {
    const result = run(compress(cpio([['init', Buffer.alloc(0)]])), ['init'], '--inventory', inventory);
    // Attributing a package must never allow its files through the image policy.
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unlisted root path/);
    return JSON.parse(result.stdout).packagePathMatches.packages;
  }
  const matched = measure();
  assert.equal(readFileSync(skipped, 'utf8'), '', 'only ELF inputs can reach objdump');
  const reasons = matched.filter(pkg => pkg.need === 'update');
  assert.deepEqual(reasons.map(pkg => pkg.name), ['systemd-container', 'libcurl4t64', 'libnghttp2-14']);
  assert.match(reasons[2].reason, /systemd-pull.*libcurl[.]so[.]4.*libnghttp2[.]so[.]14/);
  assert.equal(matched.find(pkg => pkg.name === 'libc6').reason, 'core');
  const foreign = Buffer.from(elf);
  foreign.writeUInt16LE(62, 18); // EM_X86_64 in an ARM64 image
  writeFileSync(pull, foreign);
  assert.deepEqual(measure().map(pkg => pkg.need), packages.map(pkg => pkg.need));
  rmSync(pull);
  assert.deepEqual(measure().map(pkg => pkg.need), packages.map(pkg => pkg.need));
});

test('the measured root separates matching package paths, shared files and missing lists', t => {
  const { dir, write } = fixture(t);
  write('usr/lib/modules/6.12/modules.builtin', 'kernel/fs/ext4/ext4.ko\n');
  write('var/lib/dpkg/status', [
    packageRecord('systemd'), packageRecord('libc6'), packageRecord('apt'),
    packageRecord('unlisted'), packageRecord('removed', 'deinstall ok config-files'),
  ].join('\n\n'));
  const binary = write('usr/bin/example', 'staged');
  symlinkSync('example', join(dirname(binary), 'alias'));
  symlinkSync('usr/bin', join(dir, 'bin'));
  write('usr/bin/apt', 'build only');
  write('var/lib/dpkg/info/systemd.list', '/.\n/usr/bin\n/bin/example\n/usr/bin/example\n/bin/alias\n');
  write('var/lib/dpkg/info/libc6:arm64.list', '/usr/bin/alias\n');
  write('var/lib/dpkg/info/apt.list', '/usr/bin/apt\n/etc/config\n');
  write('var/lib/dpkg/info/removed.list', '/usr/bin/example\n');
  const capture = spawnSync(process.execPath, [fileURLToPath(new URL('./debian-os.mjs', import.meta.url)),
    'inventory', dir], { encoding: 'utf8' });
  assert.equal(capture.status, 0, capture.stderr);
  // Prune the database before measuring. No package is assigned a new
  // file merely because its list mentioned a missing path.
  rmSync(join(dir, 'var'), { recursive: true });
  const { run } = measureFixture(t);
  const inventory = write('packages.json', capture.stdout);
  const initrd = compress(cpio([['init', Buffer.from('init')]]));
  const result = run(initrd, ['init'], '--inventory', inventory);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const { packages, shared, unmatched } = report.packagePathMatches;
  assert.deepEqual(packages.map(pkg => [pkg.name, pkg.need, pkg.paths]), [
    ['apt', 'remove', []], ['libc6', 'start', []], ['systemd', 'start', ['/usr/bin/example']],
    ['unlisted', 'review', null],
  ]);
  assert.deepEqual(shared, [{ path: '/usr/bin/alias', packages: ['libc6:arm64', 'systemd:arm64'] }]);
  assert.deepEqual(unmatched, ['/etc/config']);
  const mismatch = run(initrd, ['init'], '--inventory', write('other.json', capture.stdout.replaceAll('arm64', 'amd64')));
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /measured architecture arm64/);
});

test('package inventories preserve multiarch identities and refuse indirect metadata', t => {
  const { dir, write } = fixture(t);
  write('usr/lib/modules/6.12/modules.builtin', 'kernel/fs/ext4/ext4.ko\n');
  const status = write('var/lib/dpkg/status', [packageRecord('libc6'),
    packageRecord('libc6').replace('arm64', 'amd64')].join('\n\n'));
  write('usr/lib/example', 'library');
  write('var/lib/dpkg/info/libc6.list', '/usr/lib/example\n');
  const list = write('var/lib/dpkg/info/libc6:arm64.list', '/usr/lib/example\n');
  const inventory = readInventory(dir);
  assert.deepEqual(inventory.packages.map(pkg => [pkg.architecture, pkg.stagedPaths]), [
    ['amd64', null], ['arm64', ['/usr/lib/example']],
  ]);
  const report = { architecture: 'arm64', rootAllowlist: [{ path: '/usr/lib/example', type: 'file' }] };
  assert.throws(() => matchPackagePaths(report, { packages: [{ name: 'libc6' }] }), /staged package paths/);
  assert.throws(() => matchPackagePaths(report, { packages: [...inventory.packages, inventory.packages[0]] }),
    /Duplicate package/);
  symlinkSync(list, join(dir, 'var/lib/dpkg/info/libc6:amd64.list'));
  assert.throws(() => readInventory(dir), /regular dpkg file list/);
  rmSync(status);
  symlinkSync(list, status);
  assert.throws(() => readInventory(dir), /regular dpkg status/);
});

test('the CLI measures fixture artifacts and enforces a reviewed policy', t => {
  const { write, run } = measureFixture(t);
  const initrd = compress(cpio([['./init', Buffer.from('fixture')]]));
  const accepted = run(initrd, ['init']);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(Object.hasOwn(JSON.parse(accepted.stdout), 'packagePathMatches'), false);
  assert.equal(JSON.parse(accepted.stdout).coreBytes, 13312);
  assert.deepEqual(JSON.parse(accepted.stdout).packBytes, { wifi: 4 });
  write('tree/usr/bin/ssh', 'unexpected', 0o755);
  write('tree/usr/lib/modules/6.12/vmlinuz', 'kernel');
  const rejected = run(initrd, ['init']);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Unlisted root path: \/usr\/bin\/ssh/);
  assert.match(rejected.stderr, /Kernel copy in root: \/usr\/lib\/modules\/6.12\/vmlinuz/);
  assert.equal(JSON.parse(rejected.stdout).coreBytes, 13312);
});

test('the CLI rejects an unlisted path in later aligned or padded zstd archives', t => {
  const { run } = measureFixture(t);
  const secondPath = 'usr/lib/modules/unexpected.ko';
  const second = compress(cpio([[secondPath, Buffer.from('module')]]));
  for (const needsPadding of [false, true]) {
    const first = initrdFrame('./init', needsPadding);
    const joined = Buffer.concat([pad4(first), pad4(second)]);
    const result = run(joined, ['init']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unlisted initrd path: usr\/lib\/modules\/unexpected\.ko/);
    assert.deepEqual(JSON.parse(result.stdout).initrdAllowlist, ['init', secondPath]);
  }
});

test('the CLI lists early uncompressed microcode and rejects malformed trailing data', t => {
  const { run } = measureFixture(t);
  const microcodePath = 'kernel/x86/microcode/GenuineIntel.bin';
  const paths = ['init', microcodePath, 'usr/lib/modules/module.ko'];
  const initrd = Buffer.concat([
    cpio([[microcodePath, Buffer.from('microcode')]]),
    pad4(initrdFrame('init', true)),
    pad4(compress(cpio([[paths[2], Buffer.from('module')]]))),
  ]);
  const result = run(initrd, paths);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).initrdAllowlist, paths);
  const malformed = run(Buffer.concat([initrd, Buffer.from('garbage')]), paths);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Unrecognized initrd data/);
  assert.equal(malformed.stdout, '');
});

test('rejects size growth, changed entry types or links, missing entries, and wrong architecture', () => {
  const report = { architecture: 'amd64', coreBytes: 101, uki: { initrdBytes: 21 }, packBytes: { wifi: 11, storage: 1 },
    kernelCopies: [], rootAllowlist: [{ path: '/sbin/tool', type: 'symlink', target: 'other' },
      { path: '/usr/bin/service', type: 'file', executable: true }], initrdAllowlist: ['init', 'bin/sh'] };
  const policy = { architecture: 'arm64', maxCoreBytes: 100, maxInitrdBytes: 20, maxPackBytes: { wifi: 10, network: 1 },
    rootAllowlist: [{ path: '/sbin/tool', type: 'symlink', target: 'tool' }, { path: '/usr/bin/service', type: 'file', executable: false },
      { path: '/etc', type: 'directory' }], initrdAllowlist: ['init', 'conf'] };
  assert.deepEqual(validateImage(report, policy), [
    'Architecture amd64 does not match arm64', 'Core is 101 bytes, above its 100-byte limit',
    'Initrd is 21 bytes, above its 20-byte limit', 'Pack wifi is 11 bytes, above its 10-byte limit',
    'Unlisted pack: storage', 'Missing pack: network', 'Changed root entry: /sbin/tool', 'Changed root entry: /usr/bin/service',
    'Missing root path: /etc', 'Unlisted initrd path: bin/sh', 'Missing initrd path: conf',
  ]);
  assert.throws(() => validateImage(report, { ...policy, rootAllowlist: [] }), /reviewed allowlists/);
});

// Run the actual host-side hook against a disposable package database.
// The final EROFS fixture below intentionally has no dpkg metadata.
const runInventoryHook = [
  'hook=mkosi.postinst.d/60-capture-inventory',
  'if [ -x "$hook" ]; then',
  '  root=$out/staging',
  '  mkdir -p "$root/var/lib/dpkg/info" "$root/usr/bin" "$root/usr/lib/modules/6.12"',
  '  echo kernel/fs/ext4/ext4.ko > "$root/usr/lib/modules/6.12/modules.builtin"',
  '  pkgarch=arm64; if [ "$arch" = x86-64 ]; then pkgarch=amd64; fi',
  '  printf "Package: systemd\\nStatus: install ok installed\\nArchitecture: %s\\nVersion: 1\\n" "$pkgarch" > "$root/var/lib/dpkg/status"',
  '  printf "/usr/bin/service\\n/usr/bin/removed\\n" > "$root/var/lib/dpkg/info/systemd.list"',
  '  touch "$root/usr/bin/service" "$root/usr/bin/removed"',
  '  if [ -f fail-inventory ]; then rm "$root/var/lib/dpkg/status"; fi',
  '  SRCDIR="$PWD" BUILDROOT="$root" OUTPUTDIR="$out" "$hook" final',
  '  rm -r "$root"',
  'fi',
];

function checkedBuildFixture(t, { nativeZstd = true, withDaemon = false } = {}) {
  const { dir, write } = fixture(t);
  const src = fileURLToPath(new URL('../../', import.meta.url));
  const work = join(dir, 'lab work');
  const output = join(work, 'releases/2');
  const cpioData = cpio([['./init', Buffer.from('init')]]);
  const initrd = compress(cpioData);
  write('slot.raw', rootSlot());
  write('tree/usr/bin/service', 'fixture', 0o755);
  write('bin/uname', '#!/bin/sh\necho "$HOST_CPU"\n', 0o755);
  write('bin/mkosi', [
    '#!/bin/sh', 'set -eu',
    'for arg do case "$arg" in --output-dir=*) out=${arg#*=} ;; --architecture=*) arch=${arg#*=} ;; esac; done',
    ...runInventoryHook,
    'cp "$FIXTURE/slot.raw" "$out/canaveral_2.root-$arch.raw"',
    'cp "$FIXTURE/boot.efi" "$out/canaveral_2.efi"',
  ].join('\n'), 0o755);
  write('bin/fsck.erofs', '#!/bin/sh\ncp -R "$FIXTURE/tree" "${1#--extract=}"\n', 0o755);
  const nodeOptions = nativeZstd ? '' :
    `--require="${write('node20.cjs', 'require("node:zlib").zstdDecompressSync = undefined;\n')}"`;
  const run = (cpu, ...args) => spawnSync('sh', [join(src, 'lab/build.sh'), '2', ...args], {
    encoding: 'utf8', cwd: dir, env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
      ...(withDaemon && { CANAVERAL_CORE_SRC: dir, CANAVERAL_OS_DAEMON: join(dir, 'canaverald') }),
      NODE_OPTIONS: nodeOptions, HOST_CPU: cpu, FIXTURE: dir, CANAVERAL_OS_SRC: src, CANAVERAL_OS_WORK: work },
  });
  const report = () => JSON.parse(readFileSync(join(output, 'measurement.json'), 'utf8'));
  const check = (cpu, ...args) => {
    const result = run(cpu, ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  return { dir, work, output, write, cpioData, initrd, run, check, report };
}

test('a lab builder without native zstd checks every frame and preserves its last good release', t => {
  const { dir, work, write, cpioData, initrd, run, check, report } = checkedBuildFixture(t, { nativeZstd: false });
  // Model Debian 13's Node.js 20. Only exact, individual frames may reach
  // zstd, and the second archive must still be checked against the policy.
  const later = cpio([['bin/later', Buffer.from('tool')]]);
  write('first.zst', initrd);
  write('first.cpio', cpioData);
  write('later.zst', compress(later));
  write('later.cpio', later);
  write('bin/zstd', [
    '#!/bin/sh', 'set -eu', 'test "$*" = -qdc', 'cat > "$FIXTURE/frame"',
    'for name in first later; do',
    '  if cmp -s "$FIXTURE/frame" "$FIXTURE/$name.zst"; then cat "$FIXTURE/$name.cpio"; exit; fi',
    'done', 'exit 1',
  ].join('\n'), 0o755);
  const both = Buffer.concat([pad4(initrd), compress(later)]);
  const boot = bootFile(0x8664, both);
  write('boot.efi', boot);
  check('x86_64', '--measure');
  assert.deepEqual(report().initrdAllowlist, ['bin/later', 'init']);
  const policy = { architecture: 'amd64', maxCoreBytes: 12288 + boot.length, maxInitrdBytes: both.length,
    maxPackBytes: {}, rootAllowlist: rootAllowlist(rootEntries(join(dir, 'tree'))), initrdAllowlist: ['init'] };
  write('reviewed policy.json', JSON.stringify(policy));
  const previous = write('lab work/releases/2/previous', 'accepted');
  const unlisted = run('x86_64', '--policy', 'reviewed policy.json');
  assert.equal(unlisted.status, 1, unlisted.stderr);
  assert.match(unlisted.stderr, /Unlisted initrd path: bin\/later/);
  write('later.zst', 'invalid');
  const failed = run('x86_64', '--measure');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /zstd/);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);
});

test('a checked build replaces the lab release only after its split images pass', t => {
  const { dir, work, output, write, initrd, run, check, report } = checkedBuildFixture(t);
  for (const [cpu, machine, architecture] of [['aarch64', 0xaa64, 'arm64'], ['x86_64', 0x8664, 'amd64']]) {
    const boot = bootFile(machine, initrd);
    write('boot.efi', boot);
    check(cpu, '--measure');
    assert.equal(report().architecture, architecture);
    const staged = JSON.parse(readFileSync(join(output, 'inventory.json'), 'utf8'));
    assert.deepEqual(staged.packages[0].stagedPaths, ['/usr/bin/removed', '/usr/bin/service']);
    assert.equal(staged.packages[0].architecture, architecture);
    assert.deepEqual(report().packagePathMatches.packages[0].paths, ['/usr/bin/service']);
    const policy = { architecture, maxCoreBytes: 12288 + boot.length, maxInitrdBytes: initrd.length,
      maxPackBytes: {}, rootAllowlist: rootAllowlist(rootEntries(join(dir, 'tree'))), initrdAllowlist: ['init'] };
    write('reviewed policy.json', JSON.stringify(policy));
    check(cpu, '--policy', 'reviewed policy.json');
    assert.equal(report().coreBytes, policy.maxCoreBytes);
    assert.equal(report().packagePathMatches.packages[0].architecture, architecture);
    write('lab work/releases/2/previous', 'accepted');
    write('too small.json', JSON.stringify({ ...policy, maxCoreBytes: policy.maxCoreBytes - 1 }));
    const oversized = run(cpu, '--policy', 'too small.json');
    assert.equal(oversized.status, 1, oversized.stderr);
    assert.match(oversized.stderr, /Core is .* above its .*byte limit/);
    assert.equal(readFileSync(join(output, 'previous'), 'utf8'), 'accepted');
    assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);
  }
  write('tree/usr/bin/unplanned', 'extra', 0o755);
  const extra = run('x86_64', '--policy', 'reviewed policy.json');
  assert.equal(extra.status, 1, extra.stderr);
  assert.match(extra.stderr, /Unlisted root path: \/usr\/bin\/unplanned/);
  const mismatch = run('aarch64', '--measure');
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /architecture does not match/);
  write('lab work/tree/fail-inventory');
  const missing = run('x86_64', '--measure');
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Expected a regular dpkg status file/);
  assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);
  for (const flags of [['--policy'], ['--policy', 'missing'], ['--measure', '--policy', 'reviewed policy.json']]) {
    assert.equal(run('aarch64', ...flags).status, 2);
  }
  assert.equal(readFileSync(join(output, 'previous'), 'utf8'), 'accepted');
  assert.equal(report().architecture, 'amd64');
  check('x86_64');
  assert.equal(existsSync(join(output, 'inventory.json')), false);
  assert.equal(existsSync(join(output, 'measurement.json')), false);
  assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);
});

test('the lab provisions both foreign package execution and x86-64 guest boot', t => {
  const { dir, write } = fixture(t);
  const script = fileURLToPath(new URL('../../lab/lab-vm.sh', import.meta.url));
  // Capture the provisioning command without running it or touching a VM.
  write('bin/limactl', '#!/bin/sh\nif [ "$4" = sudo ]; then printf "%s\\n" "$7"; fi\n', 0o755);
  symlinkSync('/usr/bin/dirname', join(dir, 'bin/dirname'));
  const result = spawnSync('/bin/sh', [script, 'provision'], {
    encoding: 'utf8', env: { PATH: join(dir, 'bin') },
  });
  assert.equal(result.status, 0, result.stderr);
  const install = result.stdout.replaceAll('\\\n', ' ').match(/apt-get install ([^>\n]+)/);
  assert.ok(install);
  const packages = install[1].split(/\s+/);
  for (const name of ['qemu-user-binfmt', 'qemu-system-x86', 'ovmf']) {
    assert.ok(packages.includes(name), 'missing lab package ' + name);
  }
});

test('the x86-64 pair refuses an ARM boot file or daemon and preserves both previous releases', t => {
  const { work, write, initrd, run, check } = checkedBuildFixture(t, { withDaemon: true });
  const native = write('lab work/releases/2/native', 'unchanged');
  write('src/apps/daemon/install/fixtures/canaveral-core.service', '[Service]\n');
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  write('canaverald', elf, 0o755);
  write('boot.efi', bootFile(0x8664, initrd));
  check('aarch64', '--x86-64', '--measure');
  const release = join(work, 'pair-x86-64/releases/2');
  assert.equal(JSON.parse(readFileSync(join(release, 'measurement.json'), 'utf8')).architecture, 'amd64');
  const previous = write('lab work/pair-x86-64/releases/2/previous', 'accepted');
  write('boot.efi', bootFile(0xaa64, initrd));
  const wrongBoot = run('aarch64', '--x86-64', '--measure');
  assert.equal(wrongBoot.status, 1);
  assert.match(wrongBoot.stderr, /architecture does not match/);
  write('boot.efi', bootFile(0x8664, initrd));
  elf.writeUInt16LE(183, 18);
  write('canaverald', elf);
  const wrongDaemon = run('aarch64', '--x86-64', '--measure');
  assert.equal(wrongDaemon.status, 2);
  assert.match(wrongDaemon.stderr, /needs an x86-64 canaverald/);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  assert.equal(readFileSync(native, 'utf8'), 'unchanged');
});

test('OS lab publishes both slot artifacts even beside a stale memory image', t => {
  const { dir, write } = fixture(t);
  const lib = fileURLToPath(new URL('../../lab/lib.sh', import.meta.url));
  write('bin/uname', '#!/bin/sh\ntest "$1" = -m || exit 1\necho "$HOST_CPU"\n', 0o755);
  for (const [cpu, arch] of [['aarch64', 'arm64'], ['x86_64', 'x86-64']]) {
    const work = join(dir, cpu);
    const artifacts = ['canaveral_2.efi', 'canaveral_2.root-' + arch + '.raw'];
    for (const artifact of [...artifacts, 'canaveral-ram_2.efi']) {
      write(join(cpu, 'release input', '2', artifact), artifact);
    }
    const result = spawnSync('sh', ['-ec', '. "$1"; publish 2', 'os-test', lib], {
      env: { PATH: join(dir, 'bin') + ':' + process.env.PATH, HOST_CPU: cpu,
        CANAVERAL_OS_WORK: work, CANAVERAL_OS_RELEASES: join(work, 'release input'), LC_ALL: 'C' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const mirror = join(work, 'mirror');
    assert.deepEqual(readdirSync(mirror).sort(), ['SHA256SUMS', ...artifacts]);
    const expected = artifacts.map(artifact =>
      createHash('sha256').update(artifact).digest('hex') + '  ' + artifact + '\n').join('');
    assert.equal(readFileSync(join(mirror, 'SHA256SUMS'), 'utf8'), expected);
  }
});

// Mimic mkosi's split files without copying the padding of a sparse slot.
function splitArtifacts(write, ...steps) {
  const slot = write('bin/slot.raw', rootSlot());
  const boot = write('bin/arm64.efi', bootFile(0xaa64));
  write('bin/x86-64.efi', bootFile(0x8664));
  write('bin/mkosi', [
    '#!/bin/sh', 'set -eu',
    'for arg do case "$arg" in',
    '  --output-dir=*) out=${arg#*=} ;; --architecture=*) arch=${arg#*=} ;; --image-version=*) v=${arg#*=} ;;',
    'esac; done',
    ...runInventoryHook,
    ...steps,
    'ln "${0%/*}/slot.raw" "$out/canaveral_$v.root-$arch.raw"',
    'cp "${0%/*}/$arch.efi" "$out/canaveral_$v.efi"',
  ].join('\n'), 0o755);
  return { slot, boot };
}

test('ordinary arm64 builds enforce separate plain and daemon size limits without counting slot padding', t => {
  const { dir, write } = fixture(t);
  const src = fileURLToPath(new URL('../../', import.meta.url));
  const work = join(dir, 'lab work');
  const { slot, boot } = splitArtifacts(write);
  write('bin/uname', '#!/bin/sh\necho aarch64\n', 0o755);
  const initrd = compress(cpio([['./init', Buffer.from('init')]]));
  writeFileSync(boot, bootFile(0xaa64, initrd));
  write('tree/usr/bin/service', 'fixture', 0o755);
  write('bin/fsck.erofs', '#!/bin/sh\ncp -R "${0%/*}/../tree" "${1#--extract=}"\n', 0o755);
  const daemon = write('canaverald', 'daemon', 0o755);
  write('core/src/apps/daemon/install/fixtures/canaveral-core.service', '[Service]\n');
  for (const [binary, limit] of [['', 249224704], [daemon, 288239616]]) {
    const root = rootSlot();
    const blocks = Math.floor((limit - 4096) / 4096);
    root.writeUInt32LE(blocks, 1060);
    writeFileSync(slot, root);
    truncateSync(slot, 2 ** 31);
    const run = (...args) => spawnSync('sh', [join(src, 'lab/build.sh'), '2', ...args], {
      encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
        CANAVERAL_OS_SRC: src, CANAVERAL_OS_WORK: work, CANAVERAL_CORE_SRC: join(dir, 'core'),
        CANAVERAL_OS_DAEMON: binary },
    });
    const bootBytes = limit - blocks * 4096;
    truncateSync(boot, bootBytes);
    const exact = run();
    assert.equal(exact.status, 0, exact.stderr);
    const policy = write('permissive.json', JSON.stringify({
      architecture: 'arm64', maxCoreBytes: limit + 1, maxInitrdBytes: initrd.length, maxPackBytes: {},
      rootAllowlist: rootAllowlist(rootEntries(join(dir, 'tree'))), initrdAllowlist: ['init'],
    }));
    const measured = run('--policy', policy);
    assert.equal(measured.status, 0, measured.stderr);
    assert.equal(JSON.parse(readFileSync(join(work, 'releases/2/measurement.json'))).coreBytes, limit);
    const previous = write('lab work/releases/2/previous', 'accepted');
    truncateSync(boot, bootBytes + 1);
    for (const args of [[], ['--broken'], ['--measure'], ['--policy', policy]]) {
      const oversized = run(...args);
      assert.equal(oversized.status, 1, oversized.stderr);
      assert.match(oversized.stderr, new RegExp(`Core is ${limit + 1} bytes, above its ${limit}-byte limit`));
      assert.equal(readFileSync(previous, 'utf8'), 'accepted');
      assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);
    }
  }
});

test('ordinary x86-64 builds keep the previous release on a mismatched UKI or invalid root', t => {
  const { dir, write } = fixture(t);
  const src = fileURLToPath(new URL('../../', import.meta.url));
  const work = join(dir, 'lab work');
  const { slot } = splitArtifacts(write);
  write('bin/uname', '#!/bin/sh\necho x86_64\n', 0o755);
  const run = (...args) => spawnSync('sh', [join(src, 'lab/build.sh'), '2', ...args], {
    encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
      CANAVERAL_OS_SRC: src, CANAVERAL_OS_WORK: work },
  });
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);
  const previous = write('lab work/releases/2/previous', 'accepted');
  write('bin/x86-64.efi', bootFile(0xaa64));
  const mismatch = run();
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /Boot image architecture does not match x86-64/);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  write('bin/x86-64.efi', bootFile(0x8664));
  // The fake builder hard-links the slot. Keep the accepted file intact.
  rmSync(slot);
  writeFileSync(slot, Buffer.alloc(32768));
  const invalid = run('--broken');
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Expected a single-device, 32-bit EROFS image/);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  assert.deepEqual(readFileSync(join(work, 'releases/2/canaveral_2.root-x86-64.raw')), rootSlot());
  assert.deepEqual(readFileSync(join(work, 'releases/2/canaveral_2.efi')), bootFile(0x8664));
  assert.deepEqual(readdirSync(join(work, 'releases')), ['2']);

  // An x86-64 build does not inherit the ARM64 size ceiling.
  const large = rootSlot();
  large.writeUInt32LE(65536, 1060);
  writeFileSync(slot, large);
  truncateSync(slot, 65536 * 4096);
  const larger = run();
  assert.equal(larger.status, 0, larger.stderr);
  assert.equal(existsSync(previous), false);
  assert.equal(measureErofs(join(work, 'releases/2/canaveral_2.root-x86-64.raw')).filesystemBytes, 65536 * 4096);
});

test('ordinary disk builds refuse bundled runtimes before replacing a good release', t => {
  const { dir, write } = fixture(t);
  const src = fileURLToPath(new URL('../../', import.meta.url));
  const root = join(dir, 'staged root');
  const work = join(dir, 'lab work');
  write('bin/uname', '#!/bin/sh\necho aarch64\n', 0o755);
  splitArtifacts(write, 'export SRCDIR="$PWD"', 'for hook in mkosi.finalize.d/*; do "$hook"; done');
  const run = () => spawnSync('sh', [join(src, 'lab/build.sh'), '2'], {
    encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
      BUILDROOT: root, CANAVERAL_OS_SRC: src, CANAVERAL_OS_WORK: work },
  });
  write('staged root/usr/lib/modules/6.12/vmlinuz', 'kernel');
  const updater = write('staged root/usr/lib/systemd/systemd-sysupdate', 'updater', 0o755);
  write('staged root/usr/lib/canaveral-core/canaverald', 'daemon', 0o755);
  write('staged root/usr/share/bash-completion/completions/runc', 'data');
  write('staged root/usr/share/doc/containerd/copyright', 'notice');
  symlinkSync('containerd', join(root, 'usr/share/doc/qemu-utils'));
  const previous = write('lab work/releases/2/previous', 'accepted');
  for (const program of ['usr/bin/containerd', 'usr/local/bin/containerd-shim-runc-v2',
    'usr/sbin/runc', 'opt/bin/qemu-system-x86_64', 'usr/bin/qemu-system-aarch64']) {
    const file = write('staged root/' + program, 'runtime', 0o755);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /runtime/);
    assert.equal(readFileSync(previous, 'utf8'), 'accepted');
    rmSync(file);
  }
  const link = join(root, 'usr/bin/runc');
  symlinkSync('alternate-runtime', link);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  rmSync(link);
  const failedScan = write('bin/find', '#!/bin/sh\nexit 9\n', 0o755);
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(previous, 'utf8'), 'accepted');
  rmSync(failedScan);
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(existsSync(previous), false);
  assert.equal(readFileSync(updater, 'utf8'), 'updater');
  const definition = readFileSync(join(work, 'tree/mkosi.repart/10-root-a.conf'), 'utf8');
  const excluded = [...definition.matchAll(/^ExcludeFilesTarget=(\S+)$/gm)].map(match => match[1]);
  const omitted = path => excluded.some(dir => (path + '/').startsWith(dir.replace(/\/$/, '') + '/'));
  assert.ok(omitted('/usr/share/lintian/overrides/base-files'));
  assert.ok(!omitted('/usr/share/doc/containerd/copyright'));
});

test('only the single staged kernel is omitted from the root slot', t => {
  const { dir, write } = fixture(t);
  const definition = write('tree/mkosi.repart/10-root-a.conf', '[Partition]\nCopyFiles=/\n');
  const hook = fileURLToPath(new URL('../../lab/omit-root-kernel.sh', import.meta.url));
  const run = () => spawnSync('sh', [hook], { encoding: 'utf8',
    env: { BUILDROOT: join(dir, 'build root'), SRCDIR: join(dir, 'tree') } });
  const original = readFileSync(definition, 'utf8');
  const modules = 'build root/usr/lib/modules/';
  assert.notEqual(run().status, 0);
  const unsafe = write(modules + 'bad version/vmlinuz');
  assert.notEqual(run().status, 0);
  rmSync(unsafe);
  const image = write(modules + '6.12.122+deb13-arm64/vmlinuz', 'kernel');
  const extra = write(modules + '6.12.122+deb13-amd64/vmlinuz');
  assert.notEqual(run().status, 0);
  rmSync(extra);
  const link = join(dir, modules, '6.12.122+deb13-amd64/vmlinuz');
  rmSync(image);
  symlinkSync(write('kernel outside modules', 'kernel'), link);
  assert.notEqual(run().status, 0);
  rmSync(link);
  assert.equal(readFileSync(definition, 'utf8'), original);
  write(modules + '6.12.122+deb13-arm64/vmlinuz', 'kernel');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(image, 'utf8'), 'kernel');
  assert.equal(readFileSync(definition, 'utf8'),
    original + '\nExcludeFilesTarget=/usr/lib/modules/6.12.122+deb13-arm64/vmlinuz\n');
});

test('native labs agree on the kernel, serial console, boot firmware and update partition', t => {
  const { dir, write } = fixture(t);
  const src = fileURLToPath(new URL('../../', import.meta.url));
  write('bin/uname', '#!/bin/sh\ntest "$1" = -m || exit 1\necho "$HOST_CPU"\n', 0o755);
  splitArtifacts(write, 'printf "%s\\n" "$@" > "$CANAVERAL_OS_WORK/build-args"');
  for (const qemu of ['qemu-system-aarch64', 'qemu-system-x86_64']) {
    write('bin/' + qemu, '#!/bin/sh\nprintf "%s\\n" "${0##*/}" "$@"\n', 0o755);
  }
  const run = (cpu, ...args) => spawnSync('sh', args, {
    encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH, HOST_CPU: cpu,
      CANAVERAL_OS_SRC: src, CANAVERAL_OS_WORK: join(dir, cpu) },
  });
  for (const [cpu, arch, deb, serial, machine, firmware, vars] of [
    ['aarch64', 'arm64', 'arm64', 'ttyAMA0', 'virt', 'AAVMF/AAVMF_CODE.no-secboot.fd', 'AAVMF/AAVMF_VARS.fd'],
    ['x86_64', 'x86-64', 'amd64', 'ttyS0', 'q35', 'OVMF/OVMF_CODE_4M.fd', 'OVMF/OVMF_VARS_4M.fd'],
  ]) {
    const work = join(dir, cpu);
    const build = run(cpu, join(src, 'lab/build.sh'), '2');
    assert.equal(build.status, 0, build.stderr);
    assert.ok(readFileSync(join(work, 'build-args'), 'utf8').split('\n').includes('--architecture=' + arch));
    const staged = name => readFileSync(join(work, 'tree', name), 'utf8');
    assert.doesNotMatch(staged('mkosi.conf'), /linux-image-|^Architecture=|console=/m);
    const patterns = [...staged('mkosi.conf').matchAll(/^KernelModulesInitrdInclude=(.+)$/gm)].map(m => m[1]);
    assert.ok(patterns.includes('default'));
    for (const module of ['drivers/virtio/virtio_pci.ko', 'drivers/block/virtio_blk.ko',
      'drivers/scsi/virtio_scsi.ko', 'drivers/ata/ahci.ko', 'drivers/nvme/host/nvme.ko',
      'drivers/usb/storage/usb-storage.ko', 'fs/erofs/erofs.ko', 'fs/ext4/ext4.ko']) {
      assert.ok(patterns.some(pattern => new RegExp(pattern).test(module)), module);
    }
    assert.match(staged('mkosi.conf'), /^KernelModulesInitrdExclude=\.\*$/m);
    assert.ok(statSync(join(work, 'tree/mkosi.finalize.d/50-omit-kernel')).mode & 0o111);
    const config = staged('mkosi.conf.d/10-' + arch + '.conf');
    assert.ok(config.includes('[Match]\nArchitecture=' + arch + '\n'));
    assert.ok(config.includes('Packages=linux-image-' + deb + '\n'));
    assert.ok(config.includes('console=' + serial + ' '));
    assert.ok(staged('mkosi.extra/usr/lib/sysupdate.d/10-root.transfer')
      .includes('MatchPattern=canaveral_@v.root-%a.raw'));
    const root = 'canaveral_2.root-' + arch + '.raw';
    const result = run(cpu, '-ec', [
      '. "$CANAVERAL_OS_SRC/lab/lib.sh"',
      '(cp() { echo "$*"; }; node_install trial)',
      'node_start trial',
      'publish 2',
    ].join('\n'));
    assert.equal(result.status, 0, result.stderr);
    const args = result.stdout.trim().split('\n');
    assert.equal(args[0], '--sparse=always ' + join(work, 'releases/1/canaveral_1.raw') + ' ' + join(work, 'nodes/trial/disk.raw'));
    assert.equal(args[1], '/usr/share/' + vars + ' ' + join(work, 'nodes/trial/vars.fd'));
    assert.deepEqual(args.slice(2, 7), ['qemu-system-' + cpu, '-machine', machine, '-accel', 'kvm']);
    assert.ok(args.includes('if=pflash,format=raw,readonly=on,file=/usr/share/' + firmware));
    assert.ok(args.includes('if=pflash,format=raw,file=' + join(work, 'nodes/trial/vars.fd')));
    assert.equal(args[args.indexOf('-nic') + 1], 'user,model=virtio-net-pci');
    assert.ok(!args.includes('-netdev'));
    assert.deepEqual(readFileSync(join(work, 'mirror', root)), rootSlot());
    assert.deepEqual(readFileSync(join(work, 'mirror/canaveral_2.efi')), bootFile(arch === 'arm64' ? 0xaa64 : 0x8664));
    assert.ok(readFileSync(join(work, 'mirror/SHA256SUMS'), 'utf8').includes(root));
  }
  const old = write('other/releases/2/old', 'stored release');
  const unknown = run('other', join(src, 'lab/build.sh'), '2');
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.equal(readFileSync(old, 'utf8'), 'stored release');
});

test('the two disk guests share only a private socket and keep distinct adapters across starts', t => {
  const { dir, write } = fixture(t);
  const lib = fileURLToPath(new URL('../../lab/lib.sh', import.meta.url));
  write('bin/uname', '#!/bin/sh\necho "$HOST_CPU"\n', 0o755);
  for (const [cpu, targeted] of [['aarch64', false], ['x86_64', false], ['aarch64', true], ['x86_64', true]]) {
    const guest = targeted ? 'x86_64' : cpu;
    write('bin/qemu-system-' + guest, '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', 0o755);
    const base = join(dir, 'pair ' + cpu);
    const work = targeted ? join(base, 'pair-x86-64') : base;
    const start = node => spawnSync('sh', ['-ec',
      '. "$1"; if [ "$3" = yes ]; then x86_pair; fi; node_start_peer "$2"', 'sh', lib, node, targeted ? 'yes' : 'no'], {
      encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
        HOST_CPU: cpu, CANAVERAL_OS_WORK: base },
    });
    for (const [node, server, mac] of [
      ['control', 'on', '52:54:00:00:01:01'],
      ['worker', 'off', '52:54:00:00:01:02'],
    ]) {
      const result = start(node);
      assert.equal(result.status, 0, result.stderr);
      const args = result.stdout.trim().split('\n');
      assert.equal(args[0], join(dir, 'bin/qemu-system-' + guest));
      assert.equal(args[args.indexOf('-accel') + 1], guest === cpu ? 'kvm' : 'tcg,thread=multi');
      assert.equal(args[args.indexOf('-cpu') + 1], guest === cpu ? 'host' : 'max');
      assert.equal(args[args.indexOf('-machine') + 1], guest === 'x86_64' ? 'q35' : 'virt');
      assert.ok(args.includes('if=virtio,format=raw,file=' + join(work, 'nodes', node, 'disk.raw')));
      assert.ok(args.includes('if=pflash,format=raw,file=' + join(work, 'nodes', node, 'vars.fd')));
      assert.deepEqual(args.filter(a => ['-net', '-nic', '-netdev', '-device'].includes(a)), ['-netdev', '-device']);
      assert.equal(args[args.indexOf('-netdev') + 1],
        'stream,id=lan,server=' + server + ',addr.type=unix,addr.path=' + join(work, 'link.sock'));
      assert.equal(args[args.indexOf('-device') + 1], 'virtio-net-pci,netdev=lan,mac=' + mac);
      assert.equal(start(node).stdout, result.stdout);
    }
    const other = start('trial');
    assert.notEqual(other.status, 0);
    assert.equal(other.stdout, '');
  }
});

test('the x86-64 pair refuses a native release override, redirected output and extra flags', t => {
  const { dir, write } = fixture(t);
  const trial = fileURLToPath(new URL('../../lab/pair.sh', import.meta.url));
  const base = { PATH: process.env.PATH, CANAVERAL_OS_WORK: dir };
  const run = (env, ...args) => spawnSync('sh', [trial, '--x86-64', ...args],
    { cwd: dir, env: { ...base, ...env }, encoding: 'utf8' });
  assert.equal(run({}, '--extra').status, 2);
  assert.equal(run({ CANAVERAL_OS_RELEASES: join(dir, 'releases') }).status, 2);
  const original = write('releases/1/native', 'unchanged');
  for (const component of ['', 'releases', 'tree', 'cache', 'broken']) {
    const link = join(dir, 'pair-x86-64', component);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(dir, 'releases'), link);
    const result = run({});
    assert.equal(result.status, 2);
    assert.match(result.stderr, /requires its own release directory/);
    rmSync(link);
  }
  assert.equal(readFileSync(original, 'utf8'), 'unchanged');
});

test('a guest needs an active network and the expected lease from its peer', t => {
  const { dir, write } = fixture(t);
  const source = readFileSync(new URL('../../lab/pair.sh', import.meta.url), 'utf8');
  const client = source.match(/<<'CLIENT'.*\n([\s\S]+?)\nCLIENT\n/)[1]
    .replaceAll('\n', ' ').replaceAll('/sys/class/net/', './').replaceAll('/run/systemd/netif/leases/', './');
  write('eth0/ifindex', '3\n');
  write('eth0/address', '52:54:00:00:01:02\n');
  const lease = 'SERVER_ADDRESS=192.0.2.1\nADDRESS=192.0.2.2\nCLIENTID=01525400000102\n';
  const check = (network = 0) => spawnSync('sh', ['-c',
    'systemctl() { return ' + network + '; }; ' + client], { cwd: dir }).status;
  assert.notEqual(check(), 0);
  write('3', lease);
  assert.equal(check(), 0);
  assert.notEqual(check(3), 0);
  for (const field of ['192.0.2.1', '192.0.2.2', '01525400000102']) {
    write('3', lease.replace(field, field + '0'));
    assert.notEqual(check(), 0, field);
  }
  write('3', lease);
  write('eth0/address', '52:54:00:00:01:03\n');
  assert.notEqual(check(), 0);
});

test('the A/B trial stages one stripped release daemon in all three images and keeps the plain baseline', t => {
  const { dir, write } = fixture(t);
  const os = join(dir, 'os source');
  const work = join(dir, 'lab work');
  const core = join(dir, 'core source');
  for (const name of ['lab/build.sh', 'lab/lib.sh', 'lab/check-core-programs.sh', 'lab/omit-root-kernel.sh',
    'lab/check-core-size.mjs', 'tools/build/debian-os/image.mjs', 'tools/build/debian-os/initrd.mjs',
    'tools/build/debian-os/inventory.mjs', 'tools/build/debian-os/firmware.mjs',
    'tools/build/debian-os/update-libraries.mjs',
    'mkosi.conf', 'mkosi.extra/usr/lib/canaveral-os/health',
    'mkosi.profiles/dev/mkosi.extra/usr/lib/sysusers.d/canaveral-core.conf']) {
    write('os source/' + name, readFileSync(new URL('../../' + name, import.meta.url)));
  }
  write('core source/Cargo.lock');
  const unit = write('core source/src/apps/daemon/install/fixtures/canaveral-core.service',
    '[Service]\nUser=canaveral-core\n');
  // No Rust toolchain, mkosi, VM or host service is invoked by this fixture.
  write('lab work/cargo/bin/rustup', '#!/bin/sh\nexit 1\n', 0o755);
  write('lab work/cargo/bin/cargo', [
    '#!/bin/sh', 'set -eu',
    'test "$PWD" = "$CANAVERAL_CORE_SRC"',
    'test "$*" = "rustc --locked --release --target-dir $CANAVERAL_OS_WORK/target -p canaverald --bin canaverald -- -C strip=symbols"',
    'mkdir -p "$CANAVERAL_OS_WORK/target/release"',
    'echo daemon >> "$CANAVERAL_OS_WORK/target/release/canaverald"',
    'chmod +x "$CANAVERAL_OS_WORK/target/release/canaverald"',
  ].join('\n'), 0o755);
  splitArtifacts(write,
    'for arg do case "$arg" in --extra-tree=*)',
    '  test -f "${arg#*=}/usr/lib/canaveral-os/break-health"; touch "$out/broken" ;; esac; done',
    'cp -R mkosi.extra "$out/staged"',
    'printf "%s\\n" "$@" > "$out/args"',
  );
  write('os source/lab/scenario.sh', 'echo "trial $CANAVERAL_OS_WORK ${CANAVERAL_OS_DAEMON:-plain}"\n');
  const run = (...args) => spawnSync('sh', [fileURLToPath(new URL('../../lab/dev.sh', import.meta.url)), 'vm', ...args], {
    encoding: 'utf8', env: { PATH: join(dir, 'bin') + ':' + process.env.PATH,
      CANAVERAL_CORE_SRC: core, CANAVERAL_OS_WORK: work, CANAVERAL_OS_SRC: os },
  });

  assert.equal(run('--unknown').status, 2);
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, 'trial ' + work + ' plain\n');
  const trial = run('--with-core');
  assert.equal(trial.status, 0, trial.stderr);
  assert.equal(trial.stdout, 'trial ' + work + '/with-core ' + work + '/target/release/canaverald\n');
  for (const version of ['1', '2', '3']) {
    const baseline = join(work, 'releases', version, 'staged');
    const release = join(work, 'with-core/releases', version);
    const tree = join(release, 'staged');
    const daemon = 'usr/lib/canaveral-core/canaverald';
    const units = 'usr/lib/systemd/system';
    const packages = dir => readFileSync(join(dir, 'args'), 'utf8').split('\n')
      .filter(arg => arg.startsWith('--package='));
    assert.deepEqual(packages(dirname(baseline)), []);
    assert.deepEqual(packages(release), ['--package=ca-certificates', '--package=systemd-resolved']);
    assert.equal(readlinkSync(join(tree, 'etc/resolv.conf')), '/run/systemd/resolve/resolv.conf');
    assert.match(readFileSync(join(tree, units, 'systemd-resolved.service.d/10-canaveral.conf'), 'utf8'),
      /^After=systemd-tmpfiles-setup.service$/m);
    const resolver = readFileSync(join(tree, 'usr/lib/systemd/resolved.conf.d/10-canaveral.conf'), 'utf8');
    assert.match(resolver, /^FallbackDNS=$/m);
    for (const setting of ['DNSStubListener', 'LLMNR', 'MulticastDNS']) {
      assert.match(resolver, new RegExp('^' + setting + '=no$', 'm'));
    }
    assert.equal(existsSync(join(baseline, daemon)), false);
    assert.equal(existsSync(join(baseline, units, 'canaveral-health.service.d/core.conf')), false);
    assert.equal(existsSync(join(release, 'broken')), version === '3');
    assert.equal(readFileSync(join(tree, daemon), 'utf8'), 'daemon\n');
    assert.ok(statSync(join(tree, daemon)).mode & 0o111);
    assert.equal(existsSync(join(tree, 'usr/lib/canaveral-core/canaveral')), false);
    assert.deepEqual(readFileSync(join(tree, units, 'canaveral-core.service')), readFileSync(unit));
    assert.match(readFileSync(join(tree, units, 'canaveral-health.service.d/core.conf'), 'utf8'),
      /^Environment=CANAVERAL_HEALTH_CORE=1$/m);
    assert.match(readFileSync(join(tree, 'usr/lib/sysusers.d/canaveral-core.conf'), 'utf8'), /^u canaveral-core /m);
    assert.ok(JSON.parse(readFileSync(join(tree, 'etc/canaveral-core/config.json'))).node_name);
  }
  rmSync(unit);
  const missing = run('--with-core');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /matching installer unit/);
  assert.equal(missing.stdout, '');
});

test('the daemon trial cannot pass on a plain OS success after install, update or rollback', () => {
  const steps = fileURLToPath(new URL('../../lab/steps.sh', import.meta.url));
  const result = spawnSync('sh', ['-ec', [
    '. "$1"', 'node=fixture', 'node_wait() { printf "%s\\n" "$2"; }', 'run() { return 0; }',
    'booted 1 0', 'CANAVERAL_OS_DAEMON=/fixture/canaverald',
    'booted 1 0', 'booted 2 100', 'booted 2 200',
  ].join('\n'), 'sh', steps], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['canaveral-health: OK release 1',
    ...[1, 2, 2].map(n => 'canaveral-health: OK release ' + n + ' with canaverald')]);
});

test('daemon boots need a readable CA bundle and DNS appropriate to the lab link', t => {
  const { dir, write } = fixture(t);
  const steps = readFileSync(new URL('../../lab/steps.sh', import.meta.url), 'utf8')
    .replaceAll('/etc/ssl/certs/ca-certificates.crt', './bundle').replaceAll('/etc/resolv.conf', './dns');
  write('steps', steps);
  write('systemctl', '#!/bin/sh\ntest "$*" = "is-active --quiet systemd-resolved.service" && test -f active\n', 0o755);
  write('systemd-run', [
    '#!/bin/sh', 'set -eu', 'test "$5" = "--uid=canaveral-core"', 'shift 5', 'exec "$@"',
  ].join('\n'), 0o755);
  const check = (network, daemon = 'installed') => spawnSync('sh', ['-ec',
    '. ./steps; run() { sh -ec "$1"; }; check_registry_inputs "$1"', 'sh', network],
  { cwd: dir, env: { PATH: dir + ':' + process.env.PATH, CANAVERAL_OS_DAEMON: daemon } }).status;
  assert.equal(check('user', ''), 0);
  write('dns', 'nameserver 10.0.2.3\n');
  write('bundle', '-----BEGIN CERTIFICATE-----\n');
  assert.notEqual(check('user'), 0);
  write('active');
  assert.equal(check('user'), 0);
  assert.notEqual(check('private'), 0);
  write('dns', '  nameserver\t192.0.2.1\n');
  assert.notEqual(check('private'), 0);
  write('dns', '# no DNS servers\n');
  assert.equal(check('private'), 0);
  assert.notEqual(check('user'), 0);
  rmSync(join(dir, 'dns'));
  assert.notEqual(check('private'), 0);
  write('dns', 'nameserver 10.0.2.3\n');
  write('bundle', '');
  assert.notEqual(check('user'), 0);
});

test('default Ethernet DHCPv4 identity survives a transient machine ID', () => {
  const file = new URL('../../mkosi.extra/usr/lib/systemd/network/80-canaveral-dhcp.network', import.meta.url);
  const network = readFileSync(file, 'utf8');
  const sections = network.split(/^(?=\[)/m);
  assert.match(sections.find(s => s.startsWith('[Network]')) ?? '', /^DHCP=yes$/m);
  assert.match(sections.find(s => s.startsWith('[DHCPv4]')) ?? '', /^ClientIdentifier=mac$/m);
});

test('the core probe checks the installed role before blessing a boot', t => {
  const { dir, write } = fixture(t);
  const probe = readFileSync(new URL('../../mkosi.extra/usr/lib/canaveral-os/health', import.meta.url), 'utf8')
    .replace('. /usr/lib/os-release', 'IMAGE_VERSION=2')
    .replaceAll('/var/lib/canaveral-core', './state')
    .replaceAll('>/dev/console', '>&1')
    .replace('/usr/lib/canaveral-os/break-health', './break-health');
  write('health', probe);
  write('findmnt', [
    '#!/bin/sh', 'case "$*" in *OPTIONS*) echo ro ;; *"/var") echo canaveral-var ;; *) echo canaveral_2 ;; esac',
  ].join('\n'), 0o755);
  write('seq', '#!/bin/sh\necho 1\n', 0o755);
  write('sleep', '#!/bin/sh\nexit 0\n', 0o755);
  write('systemd-run', [
    '#!/bin/sh', 'set -eu',
    'test "$*" = "--quiet --wait --pipe --collect --uid=canaveral-core /usr/lib/canaveral-core/canaverald --output json status --local --system"',
    'echo "$STATUS"', 'exit "$RESULT"',
  ].join('\n'), 0o755);
  function expectBoot(status, healthy, result = 0) {
    const check = spawnSync('sh', ['health'], { cwd: dir, encoding: 'utf8',
      env: { CANAVERAL_HEALTH_CORE: '1', PATH: dir + ':' + process.env.PATH,
        STATUS: JSON.stringify(status), RESULT: String(result) } });
    assert.equal(check.status, healthy ? 0 : 1, check.stderr || JSON.stringify(status));
    assert.equal(check.stdout, healthy
      ? 'canaveral-health: OK release 2 with canaverald\n'
      : 'canaveral-health: FAIL: canaverald did not reach its installed role\n');
  }
  const control = { daemonRunning: true, storePresent: true, raftRunning: true };
  const worker = { daemonRunning: true, storePresent: false, raftRunning: null, memberRunning: true };
  expectBoot(control, true);
  expectBoot({ ...control, daemonRunning: false }, false);
  expectBoot({ ...control, storePresent: false }, false);
  expectBoot({ ...control, memberRunning: true }, false);
  expectBoot({ ...control, raftRunning: false }, false);
  expectBoot(worker, false);

  write('state/node-enrolment.json');
  expectBoot(worker, true);
  expectBoot(control, false);
  expectBoot({ ...worker, memberRunning: undefined }, false);
  expectBoot({ ...worker, daemonRunning: false }, false);
  expectBoot({ ...worker, storePresent: true }, false);
  expectBoot({ ...worker, raftRunning: true }, false);
  expectBoot(worker, false, 1);

  // An enrolled control replica has both records and still needs Raft.
  write('state/replica-bootstrap.json');
  expectBoot(worker, false);
  expectBoot(control, true);
  expectBoot({ ...control, raftRunning: false }, false);
});
