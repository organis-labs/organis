# iOS room rehearsal

A simulator-only SwiftUI client and a disposable loopback host. This is a
prototype for testing the shared room protocol. No provider, developer
account, signing identity, physical phone or live relay is needed.

From the repository root after installing dependencies, use Node 24.22.2
and Xcode with an installed iOS simulator runtime. Create a new disposable
iPhone simulator using the device type and runtime from
`xcrun simctl list`. Boot it and pass its UUID and a new output path:

```sh
xcrun simctl boot "$SIMULATOR_UUID"
xcrun simctl bootstatus "$SIMULATOR_UUID"
bash apps/mobile-lab/smoke.sh "$SIMULATOR_UUID" "$NEW_OUTPUT_DIRECTORY"
```

The script installs Room Lab on that simulator. Use a fresh device to avoid
overwriting an existing lab build. The script starts a temporary host per
scenario, invokes the same client actions as the controls, and terminates
and relaunches the app. It takes screenshots and checks the host log.
These are scripted actions, not touch or accessibility tests.

| Scenario | Expected result |
| --- | --- |
| QR connection | Preview two hosts, choose the second, create its room, reopen after a lost response, connect the first and recover the second draft. Neither draft is sent. |
| Role change | Lose the response after committing a writer grant, recover and restore read-only access. |
| Mention | Select the synthetic peer, send one mention and check the inbox after both sides restart. |
| Interrupted upload | Exit after storing the first 64 KiB, reopen both ends, check progress and explicitly upload the remainder. Publish separately and verify the 128 KiB sample. |
| Interrupted publication | Exit after staging, relaunch both ends and show the unpublished sample. Explicitly resume once without resending bytes. Preserve an unrelated draft. |
| Sample attachments | Send a PNG and a binary sample. Restart both ends, verify the two payloads and confirm zero runs. |
| Extended timeline | Load 302 synthetic phases. Drop the response for 201–300, resume from 201, then relaunch and stop the same run. |
| Message receipt lost, next refresh unavailable | Restore one accepted message without relaunching. Keep the separate draft and never start a run. |
| Start response lost, next refresh unavailable | Reject an incomplete timeline, then recover queued, running and completed without relaunching or sending a second start. |
| Execution owner exits during a turn | Keep the run ID, show an interruption and retain the checkout while termination is unconfirmed. |
| Host exits after committing the message | Relaunch the host and phone. Recover one delivery and no execution from SQLite. |
| Connection closed before acceptance | No delivery. The pending message survives restart. Explicit withdrawal sends IDs only. |
| Connection closed after acceptance | One delivery. Refresh restores the receipt without a second send or a run. |
| Running turn | A stable run ID survives restart. Stop confirms termination. |
| Completed turn | Restart the host after completion. The same run ID resolves to the saved answer. |

The simulator keeps up to 25 saved drafts, one editable draft and one unresolved
send in a single atomically replaced file per host and room. Selecting a saved
draft swaps it with nonempty editor content. The menu shows only the slot and
attachment status. Older files open with no saved slots. The editor remains
editable but cannot be sent until the earlier receipt is reconciled. Reopening
only refreshes room state. A missing receipt leaves the request pending.
The app checks command, message and room IDs and compares accepted text
byte for byte. A prior delivery wins over late withdrawal. A read or write
failure in the local outbox disables sending.

The host uses a synthetic Codex server with a temporary Git workspace.
The client sends requests only to 127.0.0.1. Outside the QR scenario, the launcher
copies a short-lived random token to the simulator's app container. The host grants
this fixture access to one room and one task. This does not implement
production pairing, biometric approval, encryption in transit or remote
access. The host stores synthetic room entries in SQLite under the
temporary test root. On explicit `--resume`, the host verifies the project,
checkout, task and owner against the registration. It reconstructs the
sender view from committed rows and issues a new token. The test launcher
copies the new connection settings before reopening the app. The owner-loss rehearsal exits only the disposable
host after the synthetic turn starts. The runtime marks the old attempt
interrupted. The phone polls the recorded ownership state and blocks
additional starts on the single checkout while it is retained. A separate
Node test kills a lab host awaiting approval, verifies that the approval
is no longer valid and checks that two restarts do not release the lock.
Neither test proves worker termination or authorizes a new attempt.
While active, the app retries only a read-only room refresh on transient
transport failures and HTTP 502, 503 or 504. The delay starts at one second
and doubles up to 30 seconds. Other failures stop automatic retries until
manual refresh or reactivation. Leaving the active scene clears displayed
messages and answers and invalidates in-flight responses. Returning requests
a fresh snapshot from the same host. A missing receipt never authorizes a
resend. Drafts, execution requests, stops and result reads are never replayed.

Expand the progress section under a run to see its state transitions.
The host checks membership, read permission and the attempt for each page.
Each query returns up to 100 phases and the total count. The app assembles
the prefix advertised by the initial snapshot, then picks up newer events
on the next refresh. Only the phase and its per-attempt ordinal appear in the timeline.
Internal events, prompts, approval details and answers are excluded.

A missing ordinal or a count mismatch triggers a fresh room snapshot. The
client checks previously seen run IDs, attempt IDs and phase prefixes in
memory. After a transport failure the first page is checked again, then
the app requests remaining phases after the last complete page. Partial
records are never displayed and are cleared on backgrounding or denial.
On app restart it rebuilds from the host. The simulator holds assembled
timelines in memory. This is separate from the alert queue's range requests. The lab does not
follow a changed address or credential, recover checkpoints, or transfer
work to another device.

The simulator stores plaintext test drafts in an iOS file with complete
protection. The host database, screenshots, logs and temporary configuration
in the output directory are local test data. Keep them out of version control.
Dispose of the test simulator and output after inspection.

## Sample attachments

Use the paperclip to select or remove one built-in sample. Type a caption
and send. The host accepts only the three built-in samples. An attachment
message cannot start a run. Request verification on a delivered item to
compare the downloaded bytes with the built-in sample. No content is
automatically opened or rendered.

Small samples and verified downloads travel over loopback in plaintext. The isolated
host seals and opens it using the project vault and a disposable key set
in `sample-keys.json` under the temporary host directory. Never copy that
directory into a repository. This tests the storage and recovery path,
not end-to-end encryption or device key custody. No file picker, photo
library access or arbitrary uploads are enabled. After a crash between
staging and publication, refresh the pending status. If the host confirms
the stored upload, explicitly resume publication or withdraw the pending
message. Only the original caption and packet identity can be resumed.
The host never publishes a staged item during recovery.

For the split transfer option, the test host prepares a fixed 128 KiB
binary sample and returns its sealed envelope to the simulator. Only
metadata and per-part digests are retained in the preparation manifest.
The app saves the envelope in its protected outbox before sending any part.
The receiver stores each verified ciphertext part through the shared room
API. On relaunch, the progress bar shows the stored fraction of the sealed
envelope, which is larger than the source. Refresh only reads status.
Use the continue button to resume at the confirmed offset. Once the host
confirms full storage, publish separately. If preparation fails before
the first part is stored, withdraw the pending message and start over.
The simulator never needs a production credential or a personal file.

## Mention rehearsal

New rooms include one synthetic reader on the host. Use the @ button to
select or clear that reader before sending. Selection stays with the local
draft. The displayed name comes from the fixture and the phone checks the
message against the synthetic reader's inbox. This acknowledgement means
the host indexed a mention. It does not represent a human read receipt.

The mention scenario restarts both sides and checks for one send, one
recipient entry and no run. No second phone, push service or production
pairing is involved. The reader's inbox is visible to the sender only in
this disposable test adapter. Do not expose another user's inbox in a
production transport.

## Room role rehearsal

The fixture owner can tap the synthetic participant's role above the message
list. Confirm the selected change to switch between reading and writing.
The control is disabled during a request and while a send is unresolved.
The host supplies the only eligible pairing. A write grant covers messages
and attachments only. Switching to read-only discards unpublished uploads.

The app sends the participant UUID, desired role and the revision shown at
confirmation. A concurrent edit makes the old revision invalid. After an
uncertain outcome the app retrieves the current state without replaying the
change. The role scenario drops the first response after commit, restarts
both sides, checks the recovered writer assignment, then changes it back
to reader. This uses the same request method as the confirmation button.
It does not exercise a touch, a real peer, biometrics or production credentials.

## First connection with a QR image

On a fresh disposable simulator the first scenario runs two independent hosts
with ORGANIS_LAB_QR=1. Each emits invite.json instead of lab.json.
The local Core Image renderer reads the invitation from stdin. Only its
PNG goes to the simulator. Core Image reads one QR per image. The app
displays the host and room prefixes before a separate connection action.
The preview does not contact either host. No camera or photo access is needed.

With ORGANIS_LAB_RESERVE=1 the second QR host reserves one room ID.
Pairing and preview leave the room uncreated. Confirm creation in the app
to register the room and its initial reader in one transaction. Local drafts
stay on the device. The smoke test drops the first successful response with
ORGANIS_LAB_CREATE_LOST=1 and reopens the saved host to check the result.
Retrying creation preserves later role changes. This fixture does not
support multiple rooms on one host.

The picker reads invite.png and invite-2.png through invite-6.png in the
simulator's Documents directory. It separates saved hosts from unused
invitations. Select an invitation and confirm, or open a saved host directly.
Return to the list with the device button when no request is active.
Host prefixes must be distinct. Saved sessions are keyed by the full host ID.
Each paired host has one room. Drafts and pending transfers use a separate
file per host and room. The earlier single-host paired.json file is not
imported because it did not carry a host ID. Use a new disposable simulator.

The scripted check relaunches the app between selections, checks that
the unselected server received no requests, and verifies a different
unsent draft on each host. It does not simulate a touch on the toolbar.

The invitation expires after two minutes. The host checks the selected
host and room and consumes the invitation once before replying. An
interrupted exchange requires a fresh invitation. The app saves the
separate room credential in a file with complete file protection in
Application Support. It refuses to overwrite an existing pairing.
The host restart invalidates both the invitation and the session.
Dispose of the simulator after testing.

This is a loopback experiment on one machine. Treat the image as a secret:
any local process possessing it could redeem it first. Prefixes are
selection aids, not proof of identity. The fixture has no mutually
authenticated network transport, hardware binding, session token storage in Keychain,
physical device discovery, remote approval or production QR endpoint.

## Disconnecting one QR host

Select the disconnect action on a saved host and confirm. The app replaces
the protected connection file atomically with a pending record before the
request. That record has an empty room credential. Its separate unlink
credential can only request or confirm revocation of the original host and
room. Closing the app or losing the response leaves this host unavailable.
Retry from the device list. Only a matching acknowledgement removes the
pending record. No retry sends a draft or starts a task.

At QR exchange the app pins a fresh Ed25519 public key for that session.
The lab host keeps the corresponding private key only in memory. Revocation,
staging cleanup and a signed receipt commit in one transaction. The signed
message is the UTF-8 prefix `organis-lab-unlink-v1/` followed by the host
UUID, a slash and the room UUID. A separate key per exchange prevents
receipts from carrying over to a different session. Both online and imported
receipts must match the pinned key, host, room and pending record.

After a crash following the commit, restarting the same isolated host with
`--resume` exports the stored receipt as `revoked.json` and exits with code
56. It does not open a listener, issue a new session or write an invitation.
The simulator harness copies this receipt to the app Documents directory as
`revoked-<full-host-uuid>.json`. The saved-file action checks only this
local receipt. If the file disappears or fails validation, the host stays
pending and the app sends no request. Refresh the device list after importing
the file. A separate host retry action explicitly sends the unlink request
to the original loopback endpoint, even if a stale receipt is present.
It never overwrites or accepts the stale file. The test changes one signature byte,
checks rejection, then replaces the file with the committed receipt and
checks that the other connection remains available. This local transport
does not implement remote receipt delivery.

To test the live retry, start with a newly installed lab app on a disposable
simulator and an empty output directory. Run
`bash apps/mobile-lab/qr-smoke.sh "$SIMULATOR_UUID" "$OUTPUT" online`.
The host commits once and drops the response but stays online. The harness
checks that an invalid local file causes zero requests, then checks that
explicit online confirmation sends one request and leaves the other pairing
intact. The default offline scenario needs its own fresh install and output
directory. Both scenarios use synthetic QR images and scripted actions.

If the host stopped before the commit there is no receipt to import.
Do not infer revocation from an unresponsive host. The pinned key only
attests continuity with the original loopback exchange. It does not verify
the identity of a physical host or authenticate the first connection.

A local pending state does not prove server revocation while offline.
Previously downloaded files, local drafts and existing runs are not
removed. Use a
fresh simulator because older records may lack the receipt key.

### Optional read-only start approval

Opt in during QR pairing on a disposable simulator with biometrics enrolled.
The simulator stores a software signing key under a current-biometry Keychain
policy. This does not test Secure Enclave protection. Without enrollment a
QR session cannot start, steer or stop a task. The injected non-QR test driver remains a
separate fixture.

Review the message, host, room and execution target before authenticating.
A signature covers one read-only start for that message and target, valid
for at most 60 seconds. Unlinking fences local access and attempts key
deletion before contacting the host. Cleanup retries deletion after checking
the signed receipt. The host discards pending approvals on unlink.

The smoke script checks Swift and Node interoperability with an ephemeral
test key. It does not enroll biometrics or simulate a successful prompt.

### Stopping the current attempt

A QR stop has its own one-use challenge. The signed payload binds the host,
room, message command, run, attempt, cancellation ID and project, checkout
and task IDs. The app checks expiry again after authentication. A newer
challenge for that command replaces the previous one. If the response is
lost, refresh the run state without resending the signed request. The
injected non-QR driver can still cancel its own synthetic test runs.

### Steering an existing read-only turn

The QR host exposes a separate review and signature for each instruction.
The signature binds the host, room, original command, run, attempt, instruction
ID and input digest to one project, checkout and task. A start approval cannot
authorize steering. In the simulator, choose a running task, compose the instruction, and review
the text and execution target before authenticating. The review step sends
the text to the loopback host. The client writes only identifiers and receipt
state to a protected file before dispatch. Reopen the same room and use the
receipt button to query an unconfirmed send without transmitting its text.
The smoke script uses two separate Swift processes to test recovery and
checks all three signature formats with Node. It does not automate biometrics.

The runtime records the instruction ID before handing text to the owning
Codex process. Only an acknowledgement for the expected turn marks it
accepted. This is a delivery receipt, not proof the model followed the input.
Use the status lookup after a disconnect. Never auto-submit on an unknown
or unseen status. An ambiguous delivery blocks more input on that turn.
The journal omits instruction text. Tests use a synthetic provider.

### Drafting while waiting

On an enrolled QR connection, open a queued or approval-pending run and
choose to save an instruction on this device. This explicit save writes
plaintext to a separate file with complete file protection in the simulator.
Closing without saving discards edits. Drafts stay local until explicit
review, even when the run becomes active. The review sends the text to
the host. Dispatch still requires a separate approval for that attempt.

The draft is scoped to a host, room, command, run and attempt. A new receipt
invalidates it before network dispatch. A crash before cleanup cannot turn
the old draft into a new instruction. A terminal run permits viewing and
deleting the draft only. Unlinking does not erase stored drafts.

### Completed task details

Opening details requires independent result and detail permissions. The
host selects direct child IDs and their reviewed titles, and optionally
two immutable commits and exact relative paths. Recheck project, checkout,
room access and the selection before returning the comparison. The host
must make this selection for the requesting scope and run. Do not accept
a mobile-supplied selection. Responses omit contents, absolute paths,
session handles and unselected files. Renames appear as deletion and
addition. A comparison is not evidence that a read-only run wrote files.

The completion fixture creates two commits before launching the task.
Only one of two children and one of two paths are shared. The simulator
requests the answer and details after restarting both sides.

### Current in-app notices

The loopback host issues one opaque ticket per pairing, participant, room,
command, run, attempt, progress sequence and notifiable state. Opening a
ticket requires a current room session and separate notice permission.
The host recomputes progress before marking it read. An old ticket does
not open or mark the replacement. A ticket never approves, stops or
restarts work. The app refreshes the room and checks the returned identity
against the refreshed entry. In-app reads do not acknowledge OS delivery.

The notices scenario opens a superseded approval ticket after cancellation,
checks that the new notification is still unread, opens it and restarts both
sides. No push service, lock-screen alert or real approval is involved.

### Local iOS notifications

The bell opts a single room into local notifications. iOS permission is
separate. The app schedules a short, fixed message for each newly observed
unread ticket while refreshing a room. Its identifier contains an opaque
ticket only. No file names, message text, room names, states or approval
data are sent to Notification Center. Opening is handled only inside the
matching active room. On cold launch, select that host first. The app
rechecks access and the current attempt with the host before displaying
a read confirmation. Opening cannot authorize work.

The client remembers scheduled tickets across launches and removes old
requests and delivered notifications on refresh, disable or local unlink.
A previously scheduled generic alert may arrive before a device learns of
remote revocation. Delivery depends on the OS, Focus and notification
settings. The client does not discover new events while terminated. This
is not a remote push channel. No APNs credentials are used.

The disposable notices test requests quiet provisional authorization,
refreshes twice, checks the pending request and terminates the app. On
relaunch it inspects the OS delivery list, then tests stale and current
tickets. It injects a current identifier into the tap handler. A real
tap, physical device lock screen and system reboot require separate tests.

### Read a recovered result after two restarts

Use a separate disposable simulator with no saved lab data. From the
repository root, set SIMULATOR_UUID to its booted device ID and choose a
new directory for the build and three screenshots.

```sh
mkdir "$NEW_OUTPUT_DIRECTORY"
bash apps/mobile-lab/build.sh "$NEW_OUTPUT_DIRECTORY/RoomLab.app"
xcrun simctl install "$SIMULATOR_UUID" "$NEW_OUTPUT_DIRECTORY/RoomLab.app"
node apps/mobile-lab/continuity-smoke.mjs "$SIMULATOR_UUID" "$NEW_OUTPUT_DIRECTORY/proof"
```

The Node supervisor runs the same pressure and recovery scenario as the
protocol test. A temporary key approves review of the numeric output. The
host then restarts, rejects the old token and issues a fresh QR invitation.
The app pairs without receiving the signing key. It checks the command, run
and attempt against the requested completed entry and its current snapshot.
A deliberately mismatched attempt must show an error and clear the answer.
Two subsequent launches must fetch the correct answer for the original
execution, without another invitation. This exercises the simulator UI,
not physical biometrics or production networking. Delete the disposable
simulator afterward to discard its saved lab session.

### Collection signature interoperability

Run from the repository root without a simulator, user account or login:

```sh
d=$(mktemp -d)
xcrun swiftc -parse-as-library apps/mobile-lab/{CollectionApproval,check-collection}.swift -o "$d/check-collection"
node apps/mobile-lab/collection-smoke.mjs "$d/check-collection"
```

The fixture supplies a separate expected scope including the exact expiry in
Unix milliseconds and uses an ephemeral P-256 key. The existing Ed25519
room approval key is never reused. The Swift
review accepts only the exact collection request encoding, canonical UUID
identifiers and up to 60 seconds of remaining validity. It signs the
original bytes and rechecks local eligibility and time before returning
the signature. The runtime verifies the raw signature. This fixture does
not pair a phone, display a review sheet or request biometric approval.

### Interactive simulator review

Only in a disposable simulator with a synthetic lab.json, open the
shield button and prepare an ephemeral key. Preparing a new key clears
the previous collection fixture files. From the repository root run:

```sh
container=$(xcrun simctl get_app_container "$device" org.organis.roomlab data)
node apps/mobile-lab/collection-fixture.mjs "$container/Documents"
```

Load the request, review its scope and explicitly approve it with the
simulator biometric prompt within 55 seconds. The host checks the
signature. The app rechecks the expected scope and request before starting
authentication, before signing and before returning the signature. Changing
the expiry alone requires a fresh review.

Closing, backgrounding, rejecting or completing the review
discards the in-memory key. If there is no response the host times out.
There is no automatic retry. The simulator uses a software signing key
and an LAContext prompt, not a hardware-bound key. Both scope and request
are synthetic files supplied by one local harness. They do not authenticate
a real pairing. No live room credentials are read by this helper.

### Update with an outstanding send

From the root of a trusted older checkout that supports the lost-response
fixture, build a version 1 simulator app with
`bash apps/mobile-lab/build.sh "$OLD_OUTPUT/RoomLab.app"`. For a storage
migration check, use the single-draft build from before saved drafts were
added. Return to the current repository root and run:

```sh
bash apps/mobile-lab/upgrade-smoke.sh "$OLD_OUTPUT/RoomLab.app" com.apple.CoreSimulator.SimRuntime.iOS-27-2
```

This needs the iPhone 17 Pro simulator type and a compatible installed
runtime. The script creates its own simulator and deletes it on exit.
It gives the current simulator build a test-only bundle version of 2.
It checks the installed binary and version each time. In each update
case the previous app is terminated with a pending send and a separate
draft. The new app is installed over it without uninstalling, copying the
outbox or seeding another connection.

- **after** checks that one acknowledged message and the separate draft
  survive two launches after acceptance with a lost response.
- **before** checks that a message dropped before acceptance stays pending
  with its draft until explicit withdrawal. The host sees zero messages.
- **fresh** installs the new build after removing the old container and
  repeats the lost-response case with a different host.

The fixture injects a synthetic loopback connection. This does not exercise
QR pairing, biometrics, App Store delivery or a physical device. Keep the
previous build outside the repository.
