import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { measureImage, validateImage } from './debian-os/image.mjs';
import { readInventory } from './debian-os/inventory.mjs';

const usage = `Usage:
  node tools/build/debian-os.mjs inventory STAGED_DEBIAN_ROOT
  node tools/build/debian-os.mjs measure ROOT_SLOT.raw BOOT.efi [--inventory INVENTORY.json] [--pack NAME=FILE ...] [--policy POLICY.json]

Capture inventory before pruning Debian's package database and kernel modules.
Use --inventory with the same build to compare package paths with measured
root files and symlinks. Null paths mean the package list was unavailable.
Shared paths are separate. A match does not verify file contents.
Both reports list driverSets by kernel release. These candidates follow hard
dependencies only. Review missing, excluded and unindexed modules, firmware
and soft dependencies before trimming. Shared helpers count in each pack
that needs them. moduleBytes counts the files, while packBytes measures
the supplied pack artifacts.
Measure uses fsck.erofs and kmod's modinfo on the Linux build host.
With --inventory, objdump identifies library chains for systemd-pull.
Inconclusive matches stay in review. The image's programs are never run.
firmwareReview lists declarations from loadable candidate modules by release
and group. Matches are root paths only. Links are not followed. An empty
list means no literal match and null means an unexpanded pattern.
These declarations do not establish which files a device actually loads.
The tool supports plain and zstd cpio initrds. Pass a reviewed policy to
enforce root/initrd allowlists and core/initrd/per-pack byte limits.
Use a separate policy for each architecture and daemon variant.`;

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' },
    pack: { type: 'string', multiple: true },
    inventory: { type: 'string' },
    policy: { type: 'string' },
  } });
  const [command, ...args] = positionals;
  if (values.help) console.log(usage);
  else if (command === 'inventory' && args.length === 1 && !values.pack && !values.policy && values.inventory === undefined) {
    console.log(JSON.stringify(readInventory(resolve(args[0])), null, 2));
  } else if (command === 'measure' && args.length === 2) {
    const packs = new Map();
    for (const pack of values.pack ?? []) {
      const match = /^([a-z][a-z0-9-]*)=(.+)$/.exec(pack);
      if (!match || packs.has(match[1])) throw new Error(`Invalid or duplicate pack: ${pack}`);
      packs.set(match[1], resolve(match[2]));
    }
    const inventory = values.inventory === undefined ? undefined : JSON.parse(readFileSync(values.inventory, 'utf8'));
    const report = measureImage(resolve(args[0]), resolve(args[1]), packs, inventory);
    console.log(JSON.stringify(report, null, 2));
    if (values.policy) {
      const errors = validateImage(report, JSON.parse(readFileSync(values.policy, 'utf8')));
      for (const error of errors) console.error(error);
      if (errors.length) process.exitCode = 1;
    }
  } else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
