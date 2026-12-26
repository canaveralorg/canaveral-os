# shellcheck shell=sh
# Shared helpers for the Canaveral OS lab. Source from the other lab scripts.
# Helpers take the node name as their first argument and keep their own
# variables prefixed so they never overwrite the caller's.
work=${CANAVERAL_OS_WORK:-$HOME/canaveral-os}
mirror_port=${CANAVERAL_OS_MIRROR_PORT:-8080}
releases=${CANAVERAL_OS_RELEASES:-$work/releases}

# KVM runs a native guest. mkosi and repart use the systemd architecture
# names, also expanded by sysupdate's %a on the installed guest.
lab_accel=kvm
lab_cpu=host
x86_guest() {
  lab_arch=x86-64
  lab_qemu=qemu-system-x86_64
  lab_machine=q35
  lab_code=/usr/share/OVMF/OVMF_CODE_4M.fd
  lab_vars=/usr/share/OVMF/OVMF_VARS_4M.fd
}
case $(uname -m) in
  aarch64|arm64)
    lab_arch=arm64
    lab_qemu=qemu-system-aarch64
    lab_machine=virt
    lab_code=/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd
    lab_vars=/usr/share/AAVMF/AAVMF_VARS.fd
    ;;
  x86_64) x86_guest ;;
  *) echo "The OS lab needs an arm64 or x86-64 host" >&2; exit 2 ;;
esac

# Keep the targeted build, caches and trial disks separate from the
# native A/B scenario, even when both trials run on an x86-64 builder.
x86_pair() {
  case $work in /?*) ;; *) echo "CANAVERAL_OS_WORK must be an absolute path" >&2; exit 2 ;; esac
  work=$work/pair-x86-64
  if [ -n "${CANAVERAL_OS_RELEASES:-}" ] || [ -L "$work" ] || [ -L "$work/releases" ] ||
      [ -L "$work/tree" ] || [ -L "$work/cache" ] || [ -L "$work/broken" ]; then
    echo "The x86-64 pair requires its own release directory under CANAVERAL_OS_WORK" >&2
    exit 2
  fi
  releases=$work/releases
  if [ "$lab_arch" = arm64 ]; then
    x86_guest
    lab_accel=tcg,thread=multi
    lab_cpu=max
  fi
}

valid_name() { case $1 in ''|*[!A-Za-z0-9-]*) return 1 ;; esac; }
node_dir() { valid_name "$1" || { echo "invalid node name: $1" >&2; return 1; }; echo "$work/nodes/$1"; }

# Give the guest its own persistent firmware variables for all trial boots.
node_install() {
  _d=$(node_dir "$1") || return 1
  cp --sparse=always "$releases/1/canaveral_1.raw" "$_d/disk.raw" || return 1
  cp "$lab_vars" "$_d/vars.fd"
}

# Boot node NAME under QEMU with the serial console on a Unix socket
# (commands) and a log file (output).
node_start() {
  node_boot "$1" -nic user,model=virtio-net-pci
}

# One private Ethernet segment between two disk guests. Neither endpoint
# gets QEMU user networking, a host interface or a forwarded port.
node_start_peer() {
  case $1 in
    control) _server=on;  _mac=52:54:00:00:01:01 ;;
    worker)  _server=off; _mac=52:54:00:00:01:02 ;;
    *) echo "invalid peer: $1" >&2; return 1 ;;
  esac
  node_boot "$1" -netdev "stream,id=lan,server=$_server,addr.type=unix,addr.path=$work/link.sock" \
    -device "virtio-net-pci,netdev=lan,mac=$_mac"
}

node_boot() {
  _d=$(node_dir "$1") || return 1
  shift
  "$lab_qemu" -machine "$lab_machine" -accel "$lab_accel" -cpu "$lab_cpu" -smp 2 -m 2048 \
    -drive "if=pflash,format=raw,readonly=on,file=$lab_code" \
    -drive if=pflash,format=raw,file="$_d/vars.fd" \
    -drive "if=virtio,format=raw,file=$_d/disk.raw" "$@" \
    -chardev "socket,id=s0,path=$_d/serial.sock,server=on,wait=off,logfile=$_d/serial.log" \
    -serial chardev:s0 -display none -monitor none \
    -daemonize -pidfile "$_d/qemu.pid"
}

node_stop() {
  _d=$(node_dir "$1") || return 0
  if [ -f "$_d/qemu.pid" ]; then kill "$(cat "$_d/qemu.pid")" 2>/dev/null || true; fi
  rm -f "$_d/qemu.pid"
}

# Send one shell line to the node's serial console. The connection stays open
# for 3 seconds, because a busy node reads a long line slowly. What it
# prints meanwhile is dropped: callers read the log.
node_send() {
  _d=$(node_dir "$1") || return 1
  printf '%s\n' "$2" | socat -t 3 - "UNIX-CONNECT:$_d/serial.sock" >/dev/null
}

# Serial output without carriage returns and terminal escape sequences.
# Operating system commands (ESC ]) end with BEL or with ESC \; systemd 262
# wraps every shell prompt and command in OSC 3008 context marks.
strip_escapes() { tr -d '\r' | sed 's/\x1b\[[0-9;=?!]*[a-zA-Z]//g; s/\x1b\][^\x07\x1b]*\(\x07\|\x1b\\\)//g'; }

log_size() { _d=$(node_dir "$1") || return 1; wc -c < "$_d/serial.log" 2>/dev/null || echo 0; }

# Serial output of node NAME after byte OFFSET.
node_log() { _d=$(node_dir "$1") || return 1; tail -c +"$(($2 + 1))" "$_d/serial.log" | strip_escapes; }

# Wait until PATTERN appears in the serial log after byte OFFSET.
node_wait() {
  _end=$(( $(date +%s) + ${4:-300} ))
  while [ "$(date +%s)" -lt "$_end" ]; do
    node_log "$1" "${3:-0}" 2>/dev/null | grep -a -q -- "$2" && return 0
    sleep 2
  done
  echo "timeout waiting for: $2" >&2; return 1
}

# Publish release VERSION (UKI and root partition) to the static mirror.
publish() {
  valid_name "$1" || { echo "invalid version: $1" >&2; return 1; }
  mkdir -p "$work/mirror"
  cp "$releases/$1/canaveral_$1.efi" "$releases/$1/canaveral_$1.root-$lab_arch.raw" "$work/mirror/" || return 1
  (cd "$work/mirror" && sha256sum canaveral* > SHA256SUMS)
}

# Put files on the mirror that a node must not install, such as a newer release
# of the other layout. publish() adds them to the checksums.
decoy() {
  mkdir -p "$work/mirror"
  for _f in "$@"; do echo decoy > "$work/mirror/$_f"; done
}

# Serve the mirror in the foreground of a background job we own.
mirror_start() {
  mkdir -p "$work/mirror"
  busybox httpd -f -p "127.0.0.1:$mirror_port" -h "$work/mirror" &
  echo $! > "$work/mirror.pid"
}
mirror_stop() {
  if [ -f "$work/mirror.pid" ]; then kill "$(cat "$work/mirror.pid")" 2>/dev/null || true; fi
  rm -f "$work/mirror.pid"
}
