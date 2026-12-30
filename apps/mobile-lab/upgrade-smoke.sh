#!/bin/bash
# From repo root. Only a simulator created by this invocation is modified.
set -euo pipefail
umask 077
old="${1:?Pass a trusted earlier simulator RoomLab.app}"
runtime="${2:?Pass an installed iOS runtime identifier}"
app=org.organis.roomlab
plist() { plutil -extract "$2" raw -o - "$1/Info.plist"; }
[[ $(plist "$old" CFBundleIdentifier) == "$app" && $(plist "$old" CFBundleVersion) == 1 ]]
[[ "$runtime" =~ ^com.apple.CoreSimulator.SimRuntime.iOS-[0-9]+-[0-9]+$ ]]
d=$(mktemp -d "${TMPDIR:-/tmp}/organis-upgrade.XXXXXXXX")
device=
pid=
stop_host() {
  if [[ -n "$pid" ]]; then
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" || true
    pid=
  fi
}
cleanup() {
  stop_host
  if [[ -n "$device" ]]; then
    xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
    xcrun simctl delete "$device"
  fi
  rm -rf "$d"
}
trap cleanup EXIT
new="$d/RoomLab.app"
bash apps/mobile-lab/build.sh "$new"
plutil -replace CFBundleVersion -string 2 "$new/Info.plist"
if cmp -s "$old/RoomLab" "$new/RoomLab"; then echo 'Expected two distinct builds' >&2; exit 1; fi
device=$(xcrun simctl create "RoomLab-upgrade-$$" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro "$runtime")
[[ "$device" =~ ^[A-Fa-f0-9-]{36}$ ]]
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" >/dev/null
install_build() {
  xcrun simctl install "$device" "$1"
  local installed
  installed=$(xcrun simctl get_app_container "$device" "$app" app)
  [[ $(plist "$installed" CFBundleVersion) == "$2" ]]
  cmp "$1/RoomLab" "$installed/RoomLab"
  data=$(xcrun simctl get_app_container "$device" "$app" data)
}
launch() {
  local marker="$data/Documents/$1.done"
  test ! -e "$marker"
  SIMCTL_CHILD_ROOM_LAB_SMOKE="$1" xcrun simctl launch "$device" "$app" >/dev/null
  for i in {1..100}; do
    if [[ -f "$marker" ]]; then break; fi
    sleep 0.5
  done
  test -f "$marker" || { echo "Timeout at $scenario/$1" >&2; exit 1; }
  xcrun simctl terminate "$device" "$app"
  rm "$marker"
}
for scenario in after before fresh; do
  if [[ "$scenario" != after ]]; then xcrun simctl uninstall "$device" "$app"; fi
  if [[ "$scenario" == fresh ]]; then install_build "$new" 2; else install_build "$old" 1; fi
  test ! -e "$data/Documents/lab.json"
  root="$d/$scenario"
  mkdir "$root"
  drop=$scenario
  if [[ "$scenario" == fresh ]]; then drop=after; fi
  HOME="$root" ORGANIS_LAB_ROOT="$root" ORGANIS_LAB_DROP="$drop" ORGANIS_TEST_CODEX_SCENARIO=complete \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/empty" node tests/fixtures/mobile-lab-host.mjs >"$root/host.log" 2>&1 &
  pid=$!
  for i in {1..80}; do test -s "$root/lab.json" && break; sleep 0.25; done
  cp "$root/lab.json" "$data/Documents/lab.json"
  launch lost
  if [[ "$scenario" != fresh ]]; then
    install_build "$new" 2
    cmp "$root/lab.json" "$data/Documents/lab.json"
  fi
  if [[ "$scenario" == before ]]; then
    launch missing
    launch withdraw
    grep -qx 'drop before messages 0' "$root/host.log"
    grep -qx 'withdraw messages 0 runs 0' "$root/host.log"
  else
    launch recovered
    launch recovered
    grep -qx 'drop after messages 1' "$root/host.log"
  fi
  stop_host
  [[ $(grep -c '^drop ' "$root/host.log") == 1 ]]
  if grep -Eq '^(send|start) ' "$root/host.log"; then exit 1; fi
  echo "Passed: $scenario"
done
