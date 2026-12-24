import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

// kmod -0 separates records with NUL. Each filename header is followed
// by key=value records. Check every header before assigning declarations.
function declarations(files) {
  const found = new Map();
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    const output = execFileSync('modinfo', ['-0', ...batch], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` },
    });
    let names;
    let index = 0;
    for (const field of output.split('\0')) {
      if (field.startsWith('filename:')) {
        const path = field.slice('filename:'.length).trimStart();
        if (path !== batch[index++]) throw new Error('Unexpected modinfo filename');
        names = new Set();
        found.set(path, names);
      } else if (field.startsWith('firmware=')) {
        if (!names || field === 'firmware=') throw new Error('Malformed modinfo firmware record');
        names.add(field.slice('firmware='.length));
      }
    }
    if (index !== batch.length || !output.endsWith('\0')) throw new Error('Incomplete modinfo output');
  }
  return found;
}

// Match recorded names only. Never open a firmware path supplied by a
// module or follow an extracted link. A pattern needs device-specific review.
function matches(entries, release, name) {
  if (/[*?\[]/.test(name)) return null;
  const paths = [];
  for (const base of ['/usr/lib/firmware', '/lib/firmware']) {
    for (const prefix of [`updates/${release}/`, 'updates/', `${release}/`, '']) {
      for (const suffix of ['', '.xz', '.zst']) {
        const file = entries.get(`${base}/${prefix}${name}${suffix}`);
        if (file && file.type !== 'directory') paths.push(file);
      }
    }
  }
  return paths;
}

export function reviewFirmware(root, entries, driverSets) {
  const tree = new Map(entries.map(entry => [entry.path, entry]));
  const base = realpathSync(root);
  const files = new Map();
  for (const { release, modules } of driverSets) {
    for (const module of modules) {
      const key = `${release}/${module}`;
      if (files.has(key)) continue;
      const paths = [`/usr/lib/modules/${key}`, `/lib/modules/${key}`].filter(p => tree.has(p));
      if (paths.length !== 1 || tree.get(paths[0]).type !== 'file') {
        throw new Error(`Expected one regular module file: ${key}`);
      }
      files.set(key, join(base, paths[0]));
    }
  }
  // Inspect a shared module once, then account for it in each candidate.
  const declared = declarations([...files.values()]);
  const review = [];
  for (const { release, group, modules } of driverSets) {
    const owners = new Map();
    for (const module of modules) {
      for (const name of declared.get(files.get(`${release}/${module}`))) {
        if (!owners.has(name)) owners.set(name, []);
        owners.get(name).push(module);
      }
    }
    for (const name of [...owners.keys()].sort()) {
      review.push({ release, group, name, modules: owners.get(name), matches: matches(tree, release, name) });
    }
  }
  return review;
}
