#!/bin/sh
# mkosi still has dpkg's database at post-install time. Keep the report
# in this build's output directory, outside the installed root.
set -eu
node "$SRCDIR/mkosi.inventory/debian-os.mjs" inventory "$BUILDROOT" > "$OUTPUTDIR/inventory.json"
