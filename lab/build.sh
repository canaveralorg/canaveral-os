#!/bin/sh
# Build one Canaveral OS release inside the lab VM.
# Usage: build.sh VERSION [--broken] [--measure | --policy FILE]
# Output: ~/canaveral-os/releases/VERSION/
set -eu
version=${1:-}
case $version in ''|*[!A-Za-z0-9-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
shift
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
  *) echo "usage: build.sh VERSION [--broken] [--measure | --policy FILE]" >&2; exit 2 ;;
esac
src=${CANAVERAL_OS_SRC:-$(cd "$(dirname "$0")/.." && pwd -P)}
[ -f "$src/mkosi.conf" ] || { echo "Canaveral OS source has no mkosi.conf: $src" >&2; exit 2; }
src=$(cd "$src" && pwd -P)
. "$src/lab/lib.sh"
case $work in /?*) ;; *) echo "CANAVERAL_OS_WORK must be an absolute path" >&2; exit 2 ;; esac
if [ "$lab_arch" = arm64 ] && ! command -v node >/dev/null; then
  echo "Checking the ARM64 image size requires Node.js on the builder" >&2
  exit 2
fi
if [ "$measure" = 1 ]; then
  if ! command -v node >/dev/null || ! command -v fsck.erofs >/dev/null || ! command -v jq >/dev/null; then
    echo "Measuring an image requires Node.js, fsck.erofs and jq on the builder" >&2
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
if [ -n "$daemon" ]; then
  # Stage only the daemon, its service account and the installer unit. The
  # dev profile also installs debug tools and expects a host bind mount.
  # The unprivileged service needs to read its non-secret configuration.
  umask 022
  tree=$work/tree/mkosi.extra
  units=$tree/usr/lib/systemd/system
  mkdir -p "$tree/usr/lib/canaveral-core" "$tree/usr/lib/sysusers.d" \
    "$tree/etc/canaveral-core" "$units/canaveral-health.service.d"
  install -m 0755 "$daemon" "$tree/usr/lib/canaveral-core/canaverald"
  install -m 0644 "$unit" "$units/canaveral-core.service"
  install -m 0644 "$src/mkosi.profiles/dev/mkosi.extra/usr/lib/sysusers.d/canaveral-core.conf" \
    "$tree/usr/lib/sysusers.d/canaveral-core.conf"
  printf '%s\n' '{"installation_name":"Canaveral OS lab","node_name":"canaveral-os-lab"}' \
    > "$tree/etc/canaveral-core/config.json"
  printf '%s\n' '[Unit]' 'Wants=canaveral-core.service' 'After=canaveral-core.service' \
    '[Service]' 'Environment=CANAVERAL_HEALTH_CORE=1' > "$units/canaveral-health.service.d/core.conf"
fi
set --
if [ "$broken" = 1 ]; then
  # A deliberately bad release: identical except that its health probe fails.
  mkdir -p "$work/broken/usr/lib/canaveral-os"
  : > "$work/broken/usr/lib/canaveral-os/break-health"
  set -- --extra-tree="$work/broken"
fi
cd "$work/tree"
mkosi --architecture="$lab_arch" --image-version="$version" \
  --package-cache-dir="$work/cache/packages" \
  --cache-dir="$work/cache" \
  --output-dir="$out" \
  "$@" -f build
root_slot=$out/canaveral_$version.root-$lab_arch.raw
boot_file=$out/canaveral_$version.efi
# Only ARM64 has a measured baseline. An optional policy may tighten it.
if [ "$lab_arch" = arm64 ]; then
  variant=plain
  if [ -n "$daemon" ]; then variant=daemon; fi
  node "$src/lab/check-core-size.mjs" "$variant" "$root_slot" "$boot_file"
fi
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
