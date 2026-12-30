#!/bin/bash
# Run from the repository root with a disposable, already booted simulator.
set -euo pipefail
umask 077
device="${1:?Pass a disposable simulator UUID}"
d="${2:?Pass a new output directory}"
[[ "$device" =~ ^[A-Fa-f0-9-]{36}$ ]]
mkdir "$d"
d=$(cd "$d" && pwd)
bash apps/mobile-lab/build.sh "$d/RoomLab.app"
xcrun swiftc -parse-as-library apps/mobile-lab/{CollectionApproval,check-collection}.swift -o "$d/check-collection"
node apps/mobile-lab/collection-smoke.mjs "$d/check-collection"
xcrun swiftc -parse-as-library apps/mobile-lab/{StartApproval,Steering,check-approval}.swift -o "$d/check-approval"
"$d/check-approval" "$d/steer.json" | node --input-type=module -e '
  import {createHash,createPublicKey,verify} from "node:crypto";
  import {readFileSync} from "node:fs";
  const [pub,sig,expires,steer,stop]=readFileSync(0,"utf8").trim().split(" ");
  const key=createPublicKey({format:"jwk",key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(pub,"base64").toString("base64url")}});
  const ids=Array.from({length:8},(_,i)=>"00000000-0000-4000-8000-00000000000"+(i+1));
  const hash=createHash("sha256").update("Review · 합성").digest("hex");
  const bytes=Buffer.from(["organis-lab-codex-read-only-v1",...ids.slice(0,4),hash,...ids.slice(4),expires].join("/"));
  if (!verify(null,bytes,key,Buffer.from(sig,"base64"))) throw Error("Swift approval mismatch");
  const instruction=Buffer.from(["organis-lab-codex-steer-v1",...ids.slice(0,6),hash,...ids.slice(4),expires].join("/"));
  if (!verify(null,instruction,key,Buffer.from(steer,"base64"))) throw Error("Swift steering mismatch");
  if (verify(null,instruction,key,Buffer.from(sig,"base64"))) throw Error("Approval reused");
  const cancel=Buffer.from(["organis-lab-codex-stop-v1",...ids.slice(0,6),...ids.slice(4),expires].join("/"));
  if (!verify(null,cancel,key,Buffer.from(stop,"base64"))) throw Error("Swift stop mismatch");
  for (const wrong of [sig,steer]) {
    if (verify(null,cancel,key,Buffer.from(wrong,"base64"))) throw Error("Stop approval reused");
  }
  console.log("Swift / Node start, steer and stop approvals verified");
'
"$d/check-approval" "$d/steer.json" restore
xcrun simctl install "$device" "$d/RoomLab.app"
app=org.organis.roomlab
data=$(xcrun simctl get_app_container "$device" "$app" data)
test ! -e "$data/Documents/lab.json"
bash apps/mobile-lab/qr-smoke.sh "$device" "$d"
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    xcrun simctl terminate "$device" "$app" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" || true
    pid=
  fi
  if [[ -f "$data/Documents/lab.json" ]] && cmp -s "$root/lab.json" "$data/Documents/lab.json"; then
    rm "$data/Documents/lab.json"
  fi
}
trap cleanup EXIT
launch_host() {
  HOME="$root" ORGANIS_LAB_ROOT="$root" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/empty" \
    ORGANIS_LAB_LOST_ACTION="$lost" ORGANIS_LAB_DROP="$drop" ORGANIS_TEST_CODEX_SCENARIO="$provider" node tests/fixtures/mobile-lab-host.mjs "$@" >>"$root/host.log" 2>&1 &
  pid=$!
  for i in {1..80}; do test -s "$root/lab.json" && break; sleep 0.25; done
  test -s "$root/lab.json" || { cat "$root/host.log"; exit 1; }
  cp "$root/lab.json" "$data/Documents/lab.json"
}
for scenario in notices role mention part staged media pages receiptRetry runRetry owner exit before after wait complete; do
  drop=
  lost=
  provider=complete
  case "$scenario" in
    notices) provider=approval; steps=(alertWait alertOld alertCurrent alertRead) ;;
    role) drop=role; steps=(roleLost roleRestored roleReduced) ;;
    mention) steps=(mention mentionAgain) ;;
    part) drop=part; steps=(partLost partReady partContinue partPublish) ;;
    staged) drop=staged; steps=(stageLost stageReady stageResume stageDrafts) ;;
    media) steps=(samples verifySamples) ;;
    pages) provider=wait; drop=pages; steps=(pages stop) ;;
    receiptRetry) drop=retry; lost=send; steps=(receiptRetry) ;;
    runRetry) drop=retry; lost=start; steps=(runRetry) ;;
    owner) provider=wait; drop=owner; steps=(first interrupted) ;;
    exit) drop=exit; steps=(lost recovered) ;;
    before) drop=before; steps=(lost missing withdraw) ;;
    after) drop=after; steps=(lost recovered) ;;
    wait) provider=wait; steps=(first resume stop) ;;
    complete) steps=(first resume answer) ;;
  esac
  root=$(mktemp -d "$d/host-XXXXXX")
  launch_host
  for step in "${steps[@]}"; do
    test ! -e "$data/Documents/$step.done"
    SIMCTL_CHILD_ROOM_LAB_SMOKE="$step" xcrun simctl launch "$device" "$app"
    for i in {1..60}; do
      if [[ -f "$data/Documents/$step.done" ]]; then break; fi
      sleep 0.5
    done
    test -f "$data/Documents/$step.done" || { cat "$root/host.log"; exit 1; }
    sleep 1
    xcrun simctl io "$device" screenshot "$d/$scenario-$step.png"
    xcrun simctl terminate "$device" "$app"
    rm "$data/Documents/$step.done"
    if [[ "$step" == alertWait ]]; then sleep 7; fi
    if [[ "$scenario/$step" == notices/alertCurrent || "$scenario/$step" == role/roleLost || "$scenario/$step" == mention/mention || "$scenario/$step" == owner/first || "$scenario/$step" == exit/lost || "$scenario/$step" == complete/resume || "$scenario/$step" == media/samples || "$scenario/$step" == staged/stageLost || "$scenario/$step" == part/partLost ]]; then
      if [[ "$scenario" == owner ]]; then
        kill -USR2 "$pid"
        status=0
        wait "$pid" || status=$?
        pid=
        test "$status" == 52
      elif [[ "$scenario" == part ]]; then
        status=0
        wait "$pid" || status=$?
        pid=
        test "$status" == 55
      elif [[ "$scenario" == staged ]]; then
        status=0
        wait "$pid" || status=$?
        pid=
        test "$status" == 54
      elif [[ "$scenario" == exit ]]; then
        status=0
        wait "$pid" || status=$?
        pid=
        test "$status" == 51
      else
        kill -TERM "$pid"
        wait "$pid"
        pid=
      fi
      mv "$root/lab.json" "$root/previous.json"
      launch_host --resume
      node --input-type=module - "$root" <<'JS'
import {readFileSync} from 'node:fs';
const load=name=>JSON.parse(readFileSync(process.argv[2]+'/'+name+'.json'));
const old=load('previous'), current=load('lab');
if (old.room!==current.room || old.token===current.token) throw Error('Invalid recovery identity');
JS
    fi
  done
  if [[ "$scenario" == notices ]]; then
    [[ $(grep -c '^openNotice messages 1 runs 1$' "$root/host.log") == 2 ]]
    [[ $(grep -c '^start messages 1 runs 1$' "$root/host.log") == 1 ]]
    [[ $(grep -c '^stop messages 1 runs 1$' "$root/host.log") == 1 ]]
    grep '^restored messages 1 runs 1$' "$root/host.log"
    cleanup
    continue
  fi
  if [[ "$scenario" == role ]]; then
    grep '^restored messages 0 runs 0$' "$root/host.log"
    grep '^lost role response$' "$root/host.log"
    [[ $(grep '^assigned ' "$root/host.log") == $'assigned writer 2\nassigned reader 3' ]]
    if grep -Eq '^(send|start) ' "$root/host.log"; then exit 1; fi
    cleanup
    continue
  fi
  if [[ "$scenario" == mention ]]; then
    grep '^restored messages 1 runs 0$' "$root/host.log"
    [[ $(grep -c '^send messages 1 runs 0$' "$root/host.log") == 1 ]]
    if grep -q '^start ' "$root/host.log"; then exit 1; fi
    cleanup
    continue
  fi
  if [[ "$scenario" == part ]]; then
    grep '^restored messages 0 runs 0$' "$root/host.log"
    awk '/^chunk / { if ($2!=n || (total && total!=$4)) exit 1; n+=$3; total=$4 }
         END { if (n!=total || n<=65536) exit 1 }' "$root/host.log"
    [[ $(grep -c '^resume messages 1 runs 0$' "$root/host.log") == 1 ]]
    grep '^download messages 1 runs 0$' "$root/host.log"
    ! grep -Eq '^(send|start) ' "$root/host.log" || exit 1
    cleanup
    continue
  fi
  if [[ "$scenario" == staged ]]; then
    grep '^restored messages 0 runs 0$' "$root/host.log"
    [[ $(grep -c '^resume messages 1 runs 0$' "$root/host.log") == 1 ]]
    grep '^download messages 1 runs 0$' "$root/host.log"
    ! grep -Eq '^(send|start) ' "$root/host.log" || exit 1
    cleanup
    continue
  fi
  if [[ "$scenario" == media ]]; then
    grep '^restored messages 2 runs 0$' "$root/host.log"
    [[ $(grep -c '^download messages 2 runs 0$' "$root/host.log") == 2 ]]
    [[ $(grep -c '^send ' "$root/host.log") == 2 ]]
    ! grep -q '^start ' "$root/host.log" || exit 1
    cleanup
    continue
  fi
  if [[ "$drop" == pages ]]; then
    grep '^page lost$' "$root/host.log"
    # One request per launch: recovery in the same process resumes at 201.
    [[ $(grep -c '^range 101 200$' "$root/host.log") == 2 ]]
    grep '^range 201 300$' "$root/host.log"
    grep '^range 301 302$' "$root/host.log"
    [[ $(grep -c '^start messages 1 runs 1$' "$root/host.log") == 1 ]]
    grep '^stop messages 1 runs 1$' "$root/host.log"
    cleanup
    continue
  fi
  if [[ "$drop" == retry ]]; then
    [[ $(grep -c '^received send$' "$root/host.log") == 1 ]]
    [[ $(grep -c '^refresh unavailable$' "$root/host.log") == 1 ]]
    grep '^refresh restored$' "$root/host.log"
    if [[ "$lost" == start ]]; then
      [[ $(grep -c '^received start$' "$root/host.log") == 1 ]]
      [[ $(grep -c '^omitted phase$' "$root/host.log") == 1 ]]
      grep '^lost response start messages 1 runs 1$' "$root/host.log"
    else
      ! grep -q '^received start$' "$root/host.log" || exit 1
      grep '^lost response send messages 1 runs 0$' "$root/host.log"
    fi
    cleanup
    continue
  fi
  if [[ "$scenario" == exit ]]; then
    grep '^restored messages 1 runs 0$' "$root/host.log"
    [[ $(grep -c '^exit after commit$' "$root/host.log") == 1 ]]
    ! grep -q '^start ' "$root/host.log" || exit 1
    cleanup
    continue
  fi
  if [[ "$scenario" == owner ]]; then
    grep '^restored messages 1 runs 1$' "$root/host.log"
    [[ $(grep -c '^start messages 1 runs 1$' "$root/host.log") == 1 ]]
    cleanup
    continue
  fi
  if [[ "$scenario" == complete ]]; then
    grep '^restored messages 1 runs 1$' "$root/host.log"
  fi
  if [[ -n "$drop" ]]; then
    [[ $(grep -c '^drop ' "$root/host.log") == 1 ]]
    if [[ "$drop" == before ]]; then
      grep '^drop before messages 0$' "$root/host.log"
      grep '^withdraw messages 0 runs 0$' "$root/host.log"
    else
      grep '^drop after messages 1$' "$root/host.log"
    fi
    ! grep -q '^start ' "$root/host.log" || exit 1
    cleanup
    continue
  fi
  [[ $(grep -c '^send messages 1 runs 0$' "$root/host.log") == 1 ]]
  [[ $(grep -c '^start messages 1 runs 1$' "$root/host.log") == 1 ]]
  if [[ "$scenario" == wait ]]; then grep '^stop messages 1 runs 1$' "$root/host.log"
  else grep '^result messages 1 runs 1$' "$root/host.log"; fi
  cleanup
done
