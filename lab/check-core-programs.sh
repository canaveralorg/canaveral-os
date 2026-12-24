#!/bin/sh
# Disk images get runtimes as add-ons. Check the staged root, including
# nonstandard install prefixes, without following links into the builder.
set -eu
cd "${BUILDROOT:?}"
programs=$(find . -xdev \
  \( -path ./boot -o -path ./efi -o -path ./usr/share/man \) -prune -o \
  \( -name containerd -o -name containerd-shim -o -name 'containerd-shim-*' -o -name runc -o \
     -name qemu -o -name 'qemu-*' \) \
  \( \( -type l ! -path './usr/share/doc/*' \) -o \
     \( -type f \( -perm -100 -o -perm -010 -o -perm -001 \) \) \) -print)
if [ -n "$programs" ]; then
  printf 'Bundled runtime in the core image:\n%s\n' "$programs" >&2
  exit 1
fi
