#!/bin/bash
# Fresh simulator only. Two isolated processes, separate projects and ledgers.
set -euo pipefail
umask 077
device="${1:?}"
d="${2:?}"
app=org.organis.roomlab
case "${3:-offline}" in
  offline) fault=unlink-exit; retry=qrRetry ;;
  online) fault=unlink; retry=qrOnline ;;
  *) exit 2 ;;
esac
data=$(xcrun simctl get_app_container "$device" "$app" data)
docs="$data/Documents"
test ! -e "$docs/lab.json"
test ! -e "$data/Library/Application Support/lab-hosts"
for slot in invite invite-2 invite-3 invite-4 invite-5 invite-6; do
  test ! -e "$docs/$slot.png"
done
a=$(mktemp -d "$d/host-XXXXXX")
b=$(mktemp -d "$d/host-XXXXXX")
xcrun swiftc apps/mobile-lab/render-invite.swift -o "$d/render"
pids=()
cleanup() {
  xcrun simctl terminate "$device" "$app" 2>/dev/null || true
  for pid in "${pids[@]}"; do
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" || true
  done
  if cmp -s "$a/code.png" "$docs/invite.png"; then rm "$docs/invite.png"; fi
  if cmp -s "$b/code.png" "$docs/invite-2.png"; then rm "$docs/invite-2.png"; fi
  for root in "$a" "$b"; do rm -f "$root/invite.json" "$root/code.png"; done
}
trap cleanup EXIT
for root in "$a" "$b"; do
  reserve=0
  if [[ "$root" == "$b" ]]; then reserve=1; fi
  HOME="$root" ORGANIS_LAB_ROOT="$root" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/empty" \
    ORGANIS_LAB_RESERVE="$reserve" ORGANIS_LAB_CREATE_LOST="$reserve" ORGANIS_LAB_QR=1 ORGANIS_LAB_DROP="$fault" ORGANIS_TEST_CODEX_SCENARIO=complete node tests/fixtures/mobile-lab-host.mjs >"$root/host.log" 2>&1 &
  pids+=("$!")
done
for root in "$a" "$b"; do
  for i in {1..80}; do test -s "$root/invite.json" && break; sleep 0.25; done
  test -s "$root/invite.json"
  test ! -e "$root/lab.json"
  "$d/render" < "$root/invite.json" > "$root/code.png"
done
cp "$a/code.png" "$docs/invite.png"
cp "$b/code.png" "$docs/invite-2.png"
choice=$(node -p "require(process.argv[1]).host" "$b/invite.json")
proof="$docs/revoked-$choice.json"
test ! -e "$proof"
for step in qrPreview qrConnect qrCreate qrReopen qrOther qrBack qrLost qrInvalid "$retry"; do
  test ! -e "$docs/$step.done"
  beforeA=$(wc -l < "$a/host.log")
  beforeB=$(wc -l < "$b/host.log")
  SIMCTL_CHILD_ROOM_LAB_CHOICE="$choice" SIMCTL_CHILD_ROOM_LAB_SMOKE="$step" xcrun simctl launch "$device" "$app"
  for i in {1..60}; do
    if [[ -f "$docs/$step.done" ]]; then break; fi
    sleep 0.5
  done
  test -f "$docs/$step.done" || { cat "$a/host.log" "$b/host.log"; exit 1; }
  sleep 1
  xcrun simctl io "$device" screenshot "$d/$step.png"
  xcrun simctl terminate "$device" "$app"
  rm "$docs/$step.done"
  if [[ "$step" != qrOther ]]; then [[ $(wc -l < "$a/host.log") -eq $beforeA ]]; fi
  if [[ "$step" == qrPreview || "$step" == qrOther ]]; then [[ $(wc -l < "$b/host.log") -eq $beforeB ]]; fi
  case "$step" in
    qrLost)
      if [[ "$retry" == qrOnline ]]; then
        printf '%s' '{}' > "$proof"
        continue
      fi
      status=0
      wait "${pids[1]}" || status=$?
      unset 'pids[1]'
      test "$status" == 57
      rm "$b/invite.json"
      status=0
      HOME="$b" ORGANIS_LAB_ROOT="$b" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$b/empty" \
        ORGANIS_LAB_QR=1 ORGANIS_TEST_CODEX_SCENARIO=complete node tests/fixtures/mobile-lab-host.mjs --resume >>"$b/host.log" 2>&1 || status=$?
      test "$status" == 56
      test ! -e "$b/invite.json"
      test ! -e "$b/lab.json"
      node --input-type=module - "$b/revoked.json" "$proof" <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
const receipt=JSON.parse(readFileSync(process.argv[2],'utf8'));
const bytes=Buffer.from(receipt.signature,'base64');
bytes[0]^=1;
writeFileSync(process.argv[3],JSON.stringify({...receipt,signature:bytes.toString('base64')}),{flag:'wx',mode:0o600});
JS
      ;;
    qrInvalid)
      [[ $(wc -l < "$b/host.log") -eq $beforeB ]]
      if [[ "$retry" == qrRetry ]]; then cp "$b/revoked.json" "$proof"; fi ;;
    qrOnline)
      [[ $(wc -l < "$b/host.log") -eq $((beforeB+1)) ]]
      [[ $(cat "$proof") == '{}' ]]
      rm "$proof" ;;
    qrRetry) cmp -s "$b/revoked.json" "$proof"; rm "$proof" ;;
    qrPreview) test ! -s "$a/host.log"; test ! -s "$b/host.log" ;;
    qrCreate) [[ $(grep -c '^room created$' "$b/host.log") == 1 ]] ;;
    qrConnect) ! grep -q '^room created$' "$b/host.log" || exit 1; cmp -s "$b/code.png" "$docs/invite-2.png"; rm "$docs/invite-2.png" ;;
    qrOther) cmp -s "$a/code.png" "$docs/invite.png"; rm "$docs/invite.png" ;;
  esac
done
for root in "$a" "$b"; do
  [[ $(grep -c '^paired once$' "$root/host.log") == 1 ]]
  if grep -Eq '^(send|start) ' "$root/host.log"; then exit 1; fi
done
[[ $(grep -c '^pairing revoked$' "$b/host.log") == 1 ]]
if grep -q '^pairing revoked' "$a/host.log"; then exit 1; fi
echo "Unlink committed once, invalid proof refused without network, $retry confirmed"
[[ $(grep -c '^room created$' "$b/host.log") == 1 ]]
if grep -q '^room created$' "$a/host.log"; then exit 1; fi
echo 'Explicit creation, lost response, reader and draft restored on reopen'
echo 'Two hosts, explicit selection, one exchange each, no cross-host requests, separate drafts restored'
