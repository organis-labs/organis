#!/bin/bash
set -euo pipefail
app="${1:?Specify a temporary .app output path}"
mkdir "$app"
cat >"$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.organis.roomlab</string>
<key>CFBundleName</key><string>Room Lab</string>
<key>CFBundleExecutable</key><string>RoomLab</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>17.0</string>
<key>UIDeviceFamily</key><array><integer>1</integer></array>
<key>NSFaceIDUsageDescription</key><string>확인한 읽기 전용 작업을 한 번 승인합니다.</string>
<key>UILaunchScreen</key><dict/>
</dict></plist>
PLIST
xcrun --sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios17.0-simulator" \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" "$(dirname "$0")/RoomLab.swift" "$(dirname "$0")/PairLab.swift" "$(dirname "$0")/StartApproval.swift" "$(dirname "$0")/CollectionApproval.swift" "$(dirname "$0")/CollectionLab.swift" "$(dirname "$0")/Steering.swift" "$(dirname "$0")/TaskDetails.swift" "$(dirname "$0")/DeviceAlerts.swift" -o "$app/RoomLab"
