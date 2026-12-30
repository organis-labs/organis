# Room attachment rehearsal

Use only synthetic data. The local SQLite phone and room stores still hold
message text in plaintext. The [simulator lab](../apps/mobile-lab/README.md) exercises fixed samples
over loopback with host-side keys. No file picker or pairing service is provided. The trusted adapter supplies session identity, current
membership, an approved room recipient policy in the project vault, keys and
authenticated receipts. Project membership alone does not select recipients.

1. Draft text with a stable command ID. Call `client.attach(commandId, vault,
   epoch, signingKey, type, bytes)` for one binary, PNG or JPEG payload up to
   2 MiB. A pending reservation prevents a concurrent text-only send. If
   preparation fails, explicitly select the file again. No file path is saved.
2. On explicit send, pass `client.upload(commandId)` to `room.stage`. An
   interrupted upload retries the entire stored envelope with the same ID.
   A duplicate returns the original receipt. No room entry exists yet.
   Up to eight unpublished envelopes per sender per room may be staged.
3. Call `client.take(commandId, uploadReceipt)` and pass the resulting packet
   to `room.accept`. After a lost acknowledgement use `room.lookup` and
   `client.reconcile`. Never repeat an uncertain send automatically.
4. A current reader may request `room.download(messageId, vault, privateKey)`
   for a published entry. The room accepts opaque blobs. Only the recipient
   verifies the signature, room and command binding during open. A staged or
   published blob may therefore still be unreadable. Treat MIME labels as
   untrusted metadata. Never automatically open, render or execute content.
5. Revoke on both sides. The phone drops local envelopes and the host removes
   unpublished ones. Published history remains for authorized readers. This
   is logical removal, with no guarantee of secure erasure or remote recall.

The adapter still needs authenticated transport, key rotation on membership
changes, retention and orphan cleanup, and actual device interruption tests.

## Find unsent drafts after restart

In the SQLite rehearsal call `client.drafts()` after reopening the original
room and pairing. It returns `{items,next}` in creation order. Each item
contains only a command ID and attachment state. No message, key, file path
or upload data is returned. Read the first 25 entries by default or pass
`{limit: 100}` for the maximum. While next is non-null, pass it as
`client.drafts({after:next})`. A sent or discarded cursor still works within
the same room. If access changes, clear the list and recheck membership.
Pages reflect current state, not a snapshot of the entire list.

Only open a selected draft using `client.status(commandId)`. Check its current
state again before offering to send. A null attachment means text only.
For `preparing`, ask the user to reselect the file or discard the draft.
For `sealed`, retain the same ID when checking upload progress. Never resume
an upload or send a draft solely because the client reconnected. Look up
uncertain deliveries separately with `client.unresolved()`. The Swift lab
uses its own single draft store and does not call this SQLite API.

## Cancel and recover delivery

The host must authorize the user action before taking a draft. For the
control cutover rehearsal, first provision a new control journal with
[an independent checkpoint](cutover-parity.md#reopening-the-writer-journal).
Wire the authenticated client and room to
`mobileDelivery(authorityDb, session, client, room, witnessDb)`. Call `begin(packet,
approval)` immediately after `take`, before transport. Send only when
`dispatch` is true. A stale writer or interrupted handoff between these
stores may leave a locally uncertain packet without a journal attempt.
Never infer permission to deliver from a missing journal entry.

- On explicit cancellation call `client.cancel(commandId)`. A draft with
  no sealed upload is discarded locally. For a returned request, send
  only that request to `room.cancel`. The first host transaction wins.
  A prior delivery returns its existing acknowledgement. Otherwise the
  host records a durable rejection and removes the unpublished blob.
  This cannot retract a published message or terminate a running task.
- After restart, inspect `client.unresolved()` and the authority's
  `unresolved()` list. For journaled attempts call `recover(commandId)`
  even if the phone already recorded the result. Recovery checks the
  authenticated room receipt, reconciles the phone first, then settles
  the writer journal. A crash between commits leaves the switch blocked.
- For unjournaled drafts use `room.lookup` and `client.reconcile` directly.
  A missing receipt leaves delivery uncertain. A user can repeat a pending
  cancellation with the same ID. Never automatically retry the message.
  Retain rejection records for as long as old packets can arrive.

## Start, observe and stop a linked local run

The host can pass a fourth argument `{runtime, authorize, launch}` to `mobileRoom`.
Use a separate local runtime database and a synchronous grant check. The
host is responsible for authenticating the session and matching the current
grant to the target, including the accepted message digest and checkout.
Do not expose this constructor, the runtime, or grant callbacks over IPC.

The host selects a registered project, checkout and task via `launch`
(`projectId`, `checkoutId`, `taskId`, optional `model` and `executable`).
Only the sender can call `startRun(commandId)` on an accepted text message.
Delivery alone never launches anything. The host checks current `read-run`
and `start-run` grants before resolving the workspace and again under the
room lock when enqueuing. A grant check must be synchronous and repeatable.
The host must enforce any single-writer policy in its grant check. The room
uses the CLI profile in read-only mode and refuses messages with attachments.

Use `runStatus(commandId)` to recover a lost response. Only the same accepted
message digest, task and execution scope can match. Existing runs without a
room digest stay local. A separate `read-result` grant is required for
`runResult({commandId, runId, attemptId})` on a completed attempt. The answer
can contain private material. It is returned only on request, never appended
to room history. Do not authorize a device solely because it has room access.

A writer with both read and stop grants can call
`stopRun({commandId, runId, attemptId, cancelId})`. Generate a new UUID for
each stop intent and retain it across repeated taps for that intent.

After an uncertain reply, reload status. A request can leave a run in
`cancelling`. Only `cancelled` confirms cancellation. Preserve `interrupted`
and the ownership flag when the runtime cannot confirm termination. Stopping
an execution preserves its room entry. Withdrawing an unpublished message
does not stop any execution. The local test uses the synthetic Codex server
and does not provide device authentication or a mobile transport.

## Resume after the upload commits

For a new upload, use `client.upload(commandId,{bindPacket:true})` and
pass the result to `room.stage`. The host atomically stores a digest of the
complete intended packet alongside the opaque envelope. After losing the
stage response, first check `room.lookup` for a terminal receipt. If none
exists, request `room.pendingAttachment(commandId,messageId)` through the
authenticated channel. It returns a short receipt only to a current writer
with that sender identity. An unbound upload has no resumable receipt.

While the client state is still unsent, pass the recovered receipt to
`client.take` only on explicit confirmation. Publish the returned packet
without re-uploading bytes. If the client is already uncertain, reconcile
delivery instead. The digest matches the original intent and does not
authenticate the transport. A withdrawal or pairing revocation removes
the unpublished binding. The simulator adapter implements this same
decision using its own protected Swift outbox and host-side vault.

## Resume a partially stored ciphertext

Use this runtime path instead of the single-envelope upload for a new
transfer. The simulator uses this path for its large sample. It keeps the
single-envelope path for the two smaller ones. The fixture host prepares
the ciphertext for Swift and verifies its parts against a fixed manifest.

1. On explicit upload, call `client.uploadPart(commandId)`. Pass the returned
   object through an authenticated transport to `room.stagePart`. The ASCII
   envelope is split into 64 KiB parts. The last part can be shorter.
2. If the response has an `offset`, pass the entire response as the second
   argument to `client.uploadPart`. Never treat an intermediate response as
   a delivery receipt or permission to publish.
3. After a lost response, check `room.lookup(commandId)` for terminal state,
   then `room.pendingAttachment(commandId,messageId)` for completed staging.
   Otherwise use `room.uploadProgress(commandId,messageId)` to learn the next
   offset. When the user resumes, pass that checkpoint to the sender.
   Never restart at zero solely because a status request failed.
4. The final part promotes the verified envelope in the same transaction
   that removes its parts. Use the final receipt without an offset for
   explicit publication through `client.take` and the delivery gate.
   Reconcile any uncertain delivery before attempting another action.

Offsets count ciphertext bytes, not the original file. The server refuses
gaps, changed metadata, altered duplicates and attempts to switch transfer
modes. Partial and completed unpublished uploads share the same eight-slot
limit. Cancellation and pairing revocation remove stored parts. A final
digest failure preserves the previous prefix. If the stored prefix itself
is corrupt, withdraw and create a new command. Digests cannot replace
authenticated transport or recipient signature verification.

## Managed rooms in the host rehearsal

Use `createManaged()` on a fresh room with an authenticated owner. The lab
host uses this for new rooms. Existing external rooms keep their original
resolver and cannot be claimed. Use a trusted resolver for all participants,
including invitation targets. Never take the pairing or a grant from a packet.

The original owner can call `setMember(targetScope, role, expectedRevision)`
with a verified pairing. Use zero for first admission and the returned revision
for changes. Roles are reader, writer and removed. Only the owner can list
active assignments with `members()`. These are stored assignments. A host
grant can further restrict them or disable a pairing independently. A room
role never grants runtime approval. Downgrades and removal discard unpublished
uploads. Removing an assignment fences that pairing in the room. Rejoining
requires a fresh pairing. Owner recovery and transfer are outside this API.

This exercises local membership persistence and revocation. It does not issue
pairings, rotate vault keys, recall previously delivered data, or expose
membership controls to the phone.

### Mentions

Writers use `mentionTargets()` to select an available participant in a
managed room. Insert the returned token into the draft body. The existing
packet digest covers the exact selection, including for attachments.
The reserved syntax is `@[member:<alias>]`. The alias is an opaque UUID
specific to the room and pairing. It confers no access. Plain names and
broadcast text have no special meaning. External rooms retain plain text.

The host checks up to eight distinct recipients when committing a new
message. A stale, invalid or unavailable target rejects the entire message.
A retry of an accepted packet returns its existing receipt without resolving
recipients again. A replacement pairing must be selected afresh.

Use `mentions(after, limit)` with a room sequence cursor and
`markMentionSeen(messageId)` for an individual entry. Reading a page does
not acknowledge it. The inbox contains message references and per-pairing
seen state. It cannot start a run or authorize notifications. Existing room
history remains visible according to current room membership.
