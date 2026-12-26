# shellcheck shell=sh
# Steps shared by the lab scenarios. Source after lib.sh, with $node set.
# shellcheck disable=SC2154,SC2034 # node comes from the scenario, reboot_off goes to it

step() { printf '\n== %s\n' "$*"; }
die() { echo "FAIL: $*" >&2; exit 1; }

# Run a shell line on the node, print its output, and fail unless both the
# serial round trip and the command succeed. The output starts at a marker
# on its own line; booted() turns the console's echo off. The console sometimes
# loses a line, so one that does not start is sent again, after Ctrl-U clears
# what did arrive. The shell remembers the tag and never runs a line twice.
run() {
  run_off=$(log_size "$node"); run_tag="__done_$(date +%s%N)"
  run_line="[ \"\$lab\" = $run_tag ] || { lab=$run_tag; echo; echo begin$run_tag; $1; echo $run_tag rc=\$?; }"
  node_send "$node" "$run_line" || return 1
  if ! node_wait "$node" "^begin$run_tag\$" "$run_off" 20 2>/dev/null; then
    echo "note: the console lost a line, sending it again" >&2
    node_send "$node" "$(printf '\025')$run_line" || return 1
  fi
  node_wait "$node" "^$run_tag rc=" "$run_off" "${2:-120}" || return 1
  run_out=$(node_log "$node" "$run_off" | sed -n "/^begin$run_tag\$/,/^$run_tag rc=/p")
  printf '%s\n' "$run_out" | sed '1d;$d'
  printf '%s\n' "$run_out" | tail -n 1 | grep -q "^$run_tag rc=0\$"
}
expect() { # expect "description" "output" "pattern"
  printf '%s\n' "$2" | grep -a -q -- "$3" || die "$1: expected '$3' in:
$2"
  echo "ok: $1"
}
# Wait for release VERSION to pass its probe after byte OFFSET, then for the shell.
# It turns the echo off: a busy console prints it late, in the middle of output.
booted() {
  boot_probe "$1" "$2"
  boot_console "$1"
}
boot_probe() {
  # A plain OS success must not pass a trial that requested a running core.
  probe="canaveral-health: OK release $1"
  if [ -n "${CANAVERAL_OS_DAEMON:-}" ]; then probe="$probe with canaverald"; fi
  node_wait "$node" "$probe" "$2" 900 || die "release $1 did not pass its probe"
}
boot_console() {
  booted_end=$(( $(date +%s) + 120 ))
  until run "stty -echo" 10 >/dev/null 2>&1; do
    [ "$(date +%s)" -lt "$booted_end" ] || die "no shell on release $1"
    sleep 3
  done
}
# Check what the installed daemon can read without contacting a registry.
# User networking supplies QEMU's DNS proxy. The pair has no DNS server.
check_registry_inputs() {
  [ -n "${CANAVERAL_OS_DAEMON:-}" ] || return 0
  case $1 in
    user) dns='grep -Fxq "nameserver 10.0.2.3" /etc/resolv.conf' ;;
    private) dns='[ "$(grep -c "^[[:space:]]*nameserver[[:space:]]" /etc/resolv.conf)" = 0 ]' ;;
    *) die "unknown registry network: $1" ;;
  esac
  ca='grep -Fxq -e "-----BEGIN CERTIFICATE-----" /etc/ssl/certs/ca-certificates.crt'
  runner='systemd-run --quiet --wait --pipe --collect --uid=canaveral-core'
  run "systemctl is-active --quiet systemd-resolved.service && $runner sh -ec '$ca && $dns'" ||
    die "the installed daemon lacks the expected registry roots or DNS configuration on $1 networking"
}
# Wait until systemd-boot's entry for release VERSION is marked good. A busy
# console can lose the message about it, so ask systemd.
blessed() {
  run "for _ in \$(seq 60); do systemctl -q is-active systemd-bless-boot.service && break; sleep 1; done; systemctl is-active systemd-bless-boot.service" 90 ||
    die "release $1 was not blessed"
}
update() {
  update_out=$(run "/usr/lib/systemd/systemd-sysupdate --verify=no update" 900) || die "sysupdate failed:
$update_out"
  printf "%s\n" "$update_out" | grep -a "Successfully installed" || die "sysupdate installed nothing"
}
# Run a shell line that ends the shell it is typed in, once that has answered.
later() { run "(sleep 3; $1) & true" >/dev/null || die "the node did not take: $1"; }
reboot_node() { reboot_off=$(log_size "$node"); later "systemctl reboot"; }
