#!/bin/sh
# Create the Canaveral OS lab VM on an Apple silicon Mac with Lima.
# Nested virtualization needs an M3 or later chip and macOS 15 or later.
# Usage: lab-vm.sh [create|provision|delete]
#   provision installs the lab packages again; it is idempotent and runs as
#   part of create.
set -eu
name=${CANAVERAL_OS_LAB:-canaveral-os-lab}
repo=$(cd "$(dirname "$0")/.." && pwd -P)

provision() {
  # mkosi runs target package scripts before QEMU boots the finished disk.
  limactl shell "$name" -- sudo sh -c '
    set -eu
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq mkosi qemu-system-arm qemu-efi-aarch64 \
      systemd-boot systemd-boot-efi systemd-ukify systemd-repart \
      dosfstools mtools erofs-utils kmod busybox-static socat rsync \
      systemd-container curl jq nodejs zstd build-essential ca-certificates \
      file wget cpio unzip bc git patch perl gawk libssl-dev \
      python3 python3-pyelftools qemu-user-binfmt qemu-system-x86 ovmf >/dev/null
    usermod -aG kvm "$SUDO_USER"'
  # Restart if the kvm group does not apply to the lab user's sessions yet.
  if ! limactl shell "$name" -- test -w /dev/kvm; then
    limactl stop "$name" && limactl start --tty=false "$name"
    limactl shell "$name" -- test -w /dev/kvm
  fi
}

case "${1:-create}" in
create)
  core=$(cd "${CANAVERAL_CORE_SRC:-$repo/../canaveral}" && pwd -P) || exit 1
  if [ ! -f "$core/Cargo.lock" ]; then
    echo "Set CANAVERAL_CORE_SRC to a Canaveral core checkout." >&2
    exit 2
  fi
  mounts=$(jq -cn --arg os "$repo" --arg core "$core" \
    '[{location:$os,mountPoint:"/src",writable:false},{location:$core,mountPoint:"/core",writable:false}]')
  limactl create --tty=false --name "$name" --vm-type vz \
    --cpus 8 --memory 16 --disk 80 \
    --set ".nestedVirtualization=true | .mounts=$mounts" \
    template:debian-13
  limactl start --tty=false "$name"
  provision
  echo "lab VM $name ready; OS and core are mounted read-only at /src and /core"
  ;;
provision)
  provision
  ;;
delete)
  limactl delete --force "$name"
  ;;
*)
  echo "usage: $0 [create|provision|delete]" >&2; exit 2 ;;
esac
