# Canaveral OS

The Debian-based operating system images for [Canaveral](https://github.com/canaveralorg/canaveral).

The mkosi image definition lives at the repository root. The Apple silicon lab uses Lima and needs a separate Canaveral core checkout to build the daemon and CLI. Keep the two checkouts as siblings or set `CANAVERAL_CORE_SRC` to the core checkout before running `./dev lab`. Run `./dev vm` to exercise the A/B update and rollback in the lab.

Run `node --test tools/build/debian-os.test.mjs` to test the image measurement tools with fixtures.
