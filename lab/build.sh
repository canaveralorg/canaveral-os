#!/bin/sh
# Build one Canaveral OS release inside the lab VM.
# Usage: build.sh VERSION [--broken]
# Output: ~/canaveral-os/releases/VERSION/
set -eu
version=$1
case $version in ''|*[!A-Za-z0-9-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
broken=${2:-}
src=${CANAVERAL_OS_SRC:-$(cd "$(dirname "$0")/.." && pwd -P)}
[ -f "$src/mkosi.conf" ] || { echo "Canaveral OS source has no mkosi.conf: $src" >&2; exit 2; }
. "$src/lab/lib.sh"
out=$work/releases/$version
daemon=${CANAVERAL_OS_DAEMON:-}
if [ -n "$daemon" ]; then
  core=${CANAVERAL_CORE_SRC:-/core}
  unit=$core/src/apps/daemon/install/fixtures/canaveral-core.service
  if [ ! -f "$daemon" ] || [ ! -x "$daemon" ] || [ ! -f "$unit" ]; then
    echo "The core trial needs the built daemon and its matching installer unit" >&2
    exit 2
  fi
fi
rm -rf "$out"
mkdir -p "$work/tree" "$work/cache/packages" "$out"
rsync -a --delete --exclude='/mkosi.output' --exclude='/mkosi.cache' \
  --include='/mkosi.*' --exclude='/*' "$src/" "$work/tree/"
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
if [ "$broken" = --broken ] || [ "${CANAVERAL_OS_BROKEN:-}" = 1 ]; then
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
ls -l "$out"
