#!/bin/sh
# Build one Canaveral OS release inside the lab VM.
# Usage: build.sh VERSION [--x86-64] [--broken] [--measure | --policy FILE]
# Output: releases/VERSION/ in the work directory or its pair-x86-64 subdirectory.
set -eu
version=${1:-}
case $version in ''|*[!A-Za-z0-9-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
shift
target=
if [ "${1:-}" = --x86-64 ]; then target=x86-64; shift; fi
broken=${CANAVERAL_OS_BROKEN:-}
if [ "${1:-}" = --broken ]; then broken=1; shift; fi
measure=0
policy=
case $#:${1:-} in
  0:) ;;
  1:--measure) measure=1 ;;
  2:--policy)
    measure=1
    case $2 in /*) policy=$2 ;; *) policy=$PWD/$2 ;; esac
    if [ ! -f "$policy" ] || [ ! -r "$policy" ]; then
      echo "Image policy is missing or unreadable: $policy" >&2
      exit 2
    fi ;;
  *) echo "usage: build.sh VERSION [--x86-64] [--broken] [--measure | --policy FILE]" >&2; exit 2 ;;
esac
src=${CANAVERAL_OS_SRC:-$(cd "$(dirname "$0")/.." && pwd -P)}
[ -f "$src/mkosi.conf" ] || { echo "Canaveral OS source has no mkosi.conf: $src" >&2; exit 2; }
src=$(cd "$src" && pwd -P)
. "$src/lab/lib.sh"
case $work in /?*) ;; *) echo "CANAVERAL_OS_WORK must be an absolute path" >&2; exit 2 ;; esac
if [ "$target" = x86-64 ]; then x86_pair; fi
if ! command -v node >/dev/null; then
  echo "Checking the split image requires Node.js on the builder" >&2
  exit 2
fi
if [ "$measure" = 1 ]; then
  if ! command -v fsck.erofs >/dev/null || ! command -v jq >/dev/null; then
    echo "Measuring an image requires fsck.erofs and jq on the builder" >&2
    exit 2
  fi
  if ! node -e 'process.exit(typeof require("node:zlib").zstdDecompressSync === "function" ? 0 : 1)' &&
      ! command -v zstd >/dev/null; then
    echo "Measuring an image requires zstd on the builder when Node.js lacks it" >&2
    exit 2
  fi
fi
daemon=${CANAVERAL_OS_DAEMON:-}
if [ -n "$daemon" ]; then
  core=${CANAVERAL_CORE_SRC:-/core}
  unit=$core/src/apps/daemon/install/fixtures/canaveral-core.service
  if [ ! -f "$daemon" ] || [ ! -x "$daemon" ] || [ ! -f "$unit" ]; then
    echo "The core trial needs the built daemon and its matching installer unit" >&2
    exit 2
  fi
fi
# Keep the previous lab release reachable until this build passes its checks.
mkdir -p "$work/tree" "$work/cache/packages" "$work/releases"
out=$(mktemp -d "$work/releases/.build-$version.XXXXXXXX")
trap 'rm -rf "$out"' EXIT
trap 'exit 130' INT TERM
rsync -a --delete --exclude='/mkosi.output' --exclude='/mkosi.cache' \
  --include='/mkosi.*' --exclude='/*' "$src/" "$work/tree/"
if [ "$measure" = 1 ]; then
  # mkosi exposes the build tree as SRCDIR in its host-side script sandbox.
  # The sync above removes these inputs before the next ordinary build.
  mkdir -p "$work/tree/mkosi.postinst.d"
  rsync -a --exclude='*.test.mjs' "$src/tools/build/" "$work/tree/mkosi.inventory/"
  install -m 0755 "$src/lab/capture-inventory.sh" "$work/tree/mkosi.postinst.d/60-capture-inventory"
fi
# Only the disk builder writes a repart definition. The source checkout
# stays read-only and the directory-based development image keeps its kernel.
mkdir -p "$work/tree/mkosi.finalize.d"
install -m 0755 "$src/lab/check-core-programs.sh" "$work/tree/mkosi.finalize.d/40-check-core-programs"
install -m 0755 "$src/lab/omit-root-kernel.sh" "$work/tree/mkosi.finalize.d/50-omit-kernel"
set --
if [ -n "$daemon" ]; then
  # Registry clients use the system CA bundle and the link's DNS servers.
  # Keep the plain OS baseline independent of the daemon's dependencies.
  set -- --package=ca-certificates --package=systemd-resolved
  # The unprivileged service needs to read its non-secret configuration.
  umask 022
  tree=$work/tree/mkosi.extra
  units=$tree/usr/lib/systemd/system
  mkdir -p "$tree/usr/lib/canaveral-core" "$tree/usr/lib/sysusers.d" \
    "$tree/etc/canaveral-core" "$units/canaveral-health.service.d" \
    "$tree/usr/lib/systemd/resolved.conf.d" "$units/systemd-resolved.service.d"
  # Read the dynamic resolver file on /run without a local DNS listener
  # or public fallback servers on isolated links.
  ln -s /run/systemd/resolve/resolv.conf "$tree/etc/resolv.conf"
  printf '%s\n' '[Resolve]' 'FallbackDNS=' 'DNSStubListener=no' 'LLMNR=no' 'MulticastDNS=no' \
    > "$tree/usr/lib/systemd/resolved.conf.d/10-canaveral.conf"
  # On first boot the separate /var is empty. Let tmpfiles create /var/tmp
  # before resolved enters its private mount namespace.
  printf '%s\n' '[Unit]' 'After=systemd-tmpfiles-setup.service' \
    > "$units/systemd-resolved.service.d/10-canaveral.conf"
  install -m 0755 "$daemon" "$tree/usr/lib/canaveral-core/canaverald"
  # A cross-build can otherwise put the builder's ARM daemon on an x86 disk.
  if [ "$target" = x86-64 ]; then
    (cd "$src" && node --input-type=module -e '
      import { isTargetElf } from "./tools/build/debian-os/update-libraries.mjs";
      if (!isTargetElf(process.argv[1], 62)) process.exit(1); // EM_X86_64
    ' "$tree/usr/lib/canaveral-core/canaverald") || {
      echo "The x86-64 trial needs an x86-64 canaverald" >&2
      exit 2
    }
  fi
  install -m 0644 "$unit" "$units/canaveral-core.service"
  install -m 0644 "$src/mkosi.profiles/dev/mkosi.extra/usr/lib/sysusers.d/canaveral-core.conf" \
    "$tree/usr/lib/sysusers.d/canaveral-core.conf"
  printf '%s\n' '{"installation_name":"Canaveral OS lab","node_name":"canaveral-os-lab"}' \
    > "$tree/etc/canaveral-core/config.json"
  printf '%s\n' '[Unit]' 'Wants=canaveral-core.service' 'After=canaveral-core.service' \
    '[Service]' 'Environment=CANAVERAL_HEALTH_CORE=1' > "$units/canaveral-health.service.d/core.conf"
fi
if [ "$broken" = 1 ]; then
  # A deliberately bad release: identical except that its health probe fails.
  mkdir -p "$work/broken/usr/lib/canaveral-os"
  : > "$work/broken/usr/lib/canaveral-os/break-health"
  set -- "$@" --extra-tree="$work/broken"
fi
cd "$work/tree"
mkosi --architecture="$lab_arch" --image-version="$version" \
  --package-cache-dir="$work/cache/packages" \
  --cache-dir="$work/cache" \
  --output-dir="$out" \
  "$@" -f build
root_slot=$out/canaveral_$version.root-$lab_arch.raw
boot_file=$out/canaveral_$version.efi
# Check both split files before replacing the previous release, even when
# the builder is not producing the optional full measurement.
variant=plain
if [ -n "$daemon" ]; then variant=daemon; fi
node "$src/lab/check-core-size.mjs" "$variant" "$root_slot" "$boot_file" "$lab_arch"
if [ "$measure" = 1 ]; then
  set --
  if [ -n "$policy" ]; then set -- --policy "$policy"; fi
  node "$src/tools/build/debian-os.mjs" measure "$root_slot" "$boot_file" \
    --inventory "$out/inventory.json" "$@" > "$out/measurement.json"
  expected=$lab_arch
  if [ "$lab_arch" = x86-64 ]; then expected=amd64; fi
  jq -e --arg arch "$expected" '.architecture == $arch' "$out/measurement.json" >/dev/null ||
    { echo "Boot image architecture does not match $lab_arch" >&2; exit 1; }
fi
release=$work/releases/$version
rm -rf "$release"
mv "$out" "$release"
trap - EXIT
ls -l "$release"
