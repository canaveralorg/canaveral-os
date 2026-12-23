#!/bin/sh
# mkosi still needs vmlinuz to assemble the unified kernel image. Exclude
# just that file when repart copies the staged root into its EROFS slot.
set -eu
set -- "${BUILDROOT:?}"/usr/lib/modules/*/vmlinuz
if [ "$#" -ne 1 ] || [ ! -f "$1" ] || [ -L "$1" ]; then
  echo "Expected one regular kernel image in the staged module tree" >&2
  exit 1
fi
path=${1#"$BUILDROOT"}
case "$path" in
  *[!A-Za-z0-9_+./~-]*) echo "Unexpected kernel path in the staged module tree" >&2; exit 1 ;;
esac
definition=${SRCDIR:?}/mkosi.repart/10-root-a.conf
[ -f "$definition" ] && [ ! -L "$definition" ] || exit 1
printf '\nExcludeFilesTarget=%s\n' "$path" >> "$definition"
