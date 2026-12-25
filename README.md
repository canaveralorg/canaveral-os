# Canaveral OS

The Debian-based operating system images for [Canaveral](https://github.com/canaveralorg/canaveral).

The mkosi image definition lives at the repository root. The Apple silicon lab uses Lima and needs a separate Canaveral core checkout to build the daemon and CLI. Keep the two checkouts as siblings or set `CANAVERAL_CORE_SRC` to the core checkout before running `./dev lab`. Run `./dev vm` to exercise the A/B update and rollback in the lab.

Run `./dev check` before pushing. It checks syntax and runs the image and PR description fixtures without starting a VM. Use Node.js 24 or newer with `rsync` and `jq`. On Linux, put `cc` and `modinfo` on your path for the module fixture. The hosted `os-ci` check validates syntax only.

Record the tested commit, commands, results and any missing boot trials in the PR. For image or boot changes, also verify the installed VM on each affected architecture before claiming readiness.
