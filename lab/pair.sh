#!/bin/sh
# Run after building release 1. For the x86-64 trial on an arm64 builder:
#   sh lab/build.sh 1 --x86-64 --measure
#   sh lab/pair.sh --x86-64
# This checks boot and the private link only. The guests are not enrolled.
set -eu
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/steps.sh"
case $#:${1:-} in
  0:) ;;
  1:--x86-64) x86_pair ;;
  *) echo "usage: pair.sh [--x86-64]" >&2; exit 2 ;;
esac

# Keep both copies and the socket separate from the update lab and any
# other invocation. Never reuse an earlier disk, lease or serial log.
work=$(mktemp -d "$work/pair.XXXXXXXX")
cleanup() {
  node_stop worker
  node_stop control
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
for node in control worker; do
  mkdir -p "$(node_dir "$node")"
  node_install "$node"
done

# Send each guest snippet as one serial line, preserving the guest shell's
# quoting. Keep the network configuration in the first guest's /run.
guest() { run "$(tr '\n' ' ')"; }

step "1. boot both disks and serve one address on the private link"
node=control
node_start_peer "$node"
node_start_peer worker
# The boot probe follows network-online. Start the server as soon as the
# shell opens so neither guest waits for the network timeout.
node_wait "$node" 'Started .*serial-getty@' 0 900 || die "no serial console"
boot_console 1
guest <<'SERVER' || die "cannot configure the first guest"
(set -e; set -- /sys/class/net/e*; [ "$#" = 1 ];
mkdir -p /run/systemd/network;
printf "%s\n" "[Match]" "MACAddress=52:54:00:00:01:01"
  "[Network]" "Address=192.0.2.1/30" "DHCPServer=yes" "LinkLocalAddressing=no" "IPv6AcceptRA=no"
  "[DHCPServer]" "PoolOffset=2" "PoolSize=1" "EmitDNS=no" "EmitRouter=no"
  > /run/systemd/network/10-pair.network;
networkctl reload; networkctl reconfigure "${1##*/}")
SERVER
boot_probe 1 0
run 'systemctl is-active systemd-networkd-wait-online.service' || die "first guest network failed"
check_registry_inputs private

check_worker() {
  booted 1 0
  guest <<'CLIENT' || die "the second guest did not receive its lease from the first"
(set -e; systemctl is-active systemd-networkd-wait-online.service;
set -- /sys/class/net/e*; [ "$#" = 1 ]; [ "$(cat "$1/address")" = 52:54:00:00:01:02 ];
lease=/run/systemd/netif/leases/$(cat "$1/ifindex");
grep -Fx "SERVER_ADDRESS=192.0.2.1" "$lease";
grep -Fx "ADDRESS=192.0.2.2" "$lease";
grep -Fix "CLIENTID=01525400000102" "$lease")
CLIENT
  check_registry_inputs private
}

step "2. check the installed DHCP client"
node=worker
check_worker
later "systemctl poweroff"
dir=$(node_dir "$node")
for _ in $(seq 120); do
  [ -f "$dir/qemu.pid" ] || break
  sleep 1
done
[ ! -f "$dir/qemu.pid" ] || die "the second guest did not power off"
mv "$dir/serial.log" "$dir/first-boot.log"

step "3. cold-start the same disk and check its lease again"
node_start_peer "$node"
check_worker
step "PASS"
