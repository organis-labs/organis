# Review one handoff locally

Use a synthetic project while the device identity and transport integrations
are under development. Only use a private terminal. The source command prints
the selected goal, next steps and any explicitly included unresolved items
verbatim inside JSON. They may contain
sensitive information or untrusted instructions. Review all text as data.
Do not post it to an issue or paste it into an agent prompt.

1. Use `organis project history <registration-id>` on each independently
   registered checkout. Compare the realm and logical project UUIDs. Use the
   destination binding's hostId and checkoutId, not a folder or device label.
2. On the source, run the command below. It requires a matching code baseline
   and passing verification in the latest handoff. A clean Git status alone
   does not establish exclusive ownership.
3. In an isolated test, provide the exact one-line document to the destination
   command on stdin. The command reports blockers without echoing the notes.
   A different project or checkout stops comparison. Resolve conflicts locally
   and repeat review after editing the notes or changing the destination.

```text
organis project review-transfer <registration-id> <task-id> <target-host-uuid> <target-checkout-uuid> <codex|claude> <controller-generation>
organis project compare-transfer <registration-id>
```

For open items, the desktop and CLI resume previews report the count from
the selected record. A destination comparison reports the count from the
incoming document after checking its binding. Neither preview prints the
list. The `review-unresolved` reminder stays visible even if both copies
match. An exact match does not resolve an outstanding item.

If the source event contains unresolved items, review the entire list in
private before adding `--include-unresolved` to `review-transfer`. Without
that option no document is printed. The runtime equivalent is an explicit
`includeUnresolved: true` on the trusted selection. If any item cannot be
shared, stop and resolve the issue locally. Do not copy sensitive notes into
a summary or silently drop a restriction.

The receiver must record the identical ordered list in its own verification
event. Transfers without outstanding items retain the previous wire format
and require an empty list in the local record. A missing list in the source
record is not an empty list. Changing an item requires fresh approval.
Unresolved items are context only. They never authorize a command, retry
or deployment. A matching list does not establish that a blocker is resolved.

Get the controller generation from the trusted destination supervisor.
Do not infer it from a device name, registration generation or a received
document. Pending approvals cannot migrate to a replacement controller.
Each review creates a fresh command UUID and expires in five minutes.
Neither command grants permission, changes the task graph, starts an agent,
transmits a file or imports login state. The document is plaintext and
unauthenticated. Never use its fields to discover trusted keys.

## Integration boundaries

The runtime's separate delivery path rechecks the exact reviewed document,
permission, source exit and pending records after encryption. During a single
delivery attempt both the absolute expiry and elapsed time limit the two
history reads and sealing. A clock rollback invalidates that attempt.
Revoking the channel stops waiting for a stalled adapter and discards late
results. It does not forcibly stop the underlying adapter. The elapsed
budget is local to one attempt. The host must independently reject expired
or revoked approvals across restarts and retries.

The vault's
single-recipient channel uses authenticated public keys supplied by the caller,
with no account, conversation archive or recovery recipient. Replace a channel
on epoch change and abort the old signal. Revocation cannot retract data
already delivered. The receiver must check current policy before starting a
new session. Every writer must use the same durable claim authority and a
stable checkout ID. A disconnected client cannot grant itself a claim.
Two independent databases cannot provide mutual exclusion.

Run `node --test tests/project-links.test.mjs tests/resume-transfer.test.mjs`
to exercise local CLI comparison and the in-memory encrypted delivery fixture.
The CLI does not provide network transport, key enrollment, real supervisor
exit evidence or automatic patch application.

## Receiver lifecycle

Both preview commands include a static resolution for each blocker. Reading
these instructions never grants a claim. A missing task or event still needs
reconciliation with the trusted destination history.

Configure the trusted supervisor's `transferAuthority` with a pinned
`transferChannel`, its local `recipientKey` and the receiving `ProjectRegistry`
as `destination`. Use the full local checkout binding including its registration ID. Pass only the envelope to
`receiveEncrypted`. A missing channel or key fails closed. The separate
`localRehearsal: true` option accepts synthetic plaintext fixtures only and
must never be selected from transport input. Mixing the two modes fails.

Abort the channel signal whenever the pairing or epoch changes. The receiver
checks liveness after opening, during approval and policy checks, and just
before the synchronous launch callback. If a claim is already held, revoke
it and confirm process exit with the supervisor before releasing the checkout.
Revocation alone cannot prove an already started process has exited.

## When Git reports no changes

The preview includes untracked files even if local Git settings hide them.
It checks the index even when status already lists changes. A skipped or assumed-unchanged
entry, a submodule, or an unreadable index (including output over 32 MiB)
prevents a matching baseline. Inspect the flags locally with `git ls-files -v`.
Use a complete checkout and repeat verification. The preview never changes
index flags or follows a submodule. This check does not cover ignored files,
prove byte equality, or replace the execution-time ownership check.

## Understanding destination differences

After the destination binding matches, `compare-transfer` can report a
`codeIssue` alongside the existing blockers. The comparison uses the reviewed
source revision and the current destination checkout. An incomplete index or
missing HEAD prevents comparison. A different commit requires revision review
before patch comparison. Preserve local edits before resolving a missing or
different patch. For `unchecked-patch`, repeat `project compare-transfer`
with `--selected-patch` and provide the approved paths and original document
on stdin. A matching result never grants write access.

## Returning to an existing task

On the destination, check the latest local event for this task and checkout.
On the sender, add `--return-to-event <destination-event-uuid>` to
`project review-transfer`. Both parties must review the exact destination
event alongside the new source event, provider, goal, unresolved items and next steps. The
runtime selection field is `returnToEvent`. Omit it for first delivery.

Use the same authenticated receiver and shared claim authority in both
directions. The destination must have no active writer for this task. When
replacing a receipt, the authority must confirm that its command finished
or was cancelled. The registry archives the previous receipt and keeps all
local notes. A repeated delivery before verification returns the same ID.
If a local decision intervenes before linking or recording verification,
stop and reconcile the histories. A return still requires a fresh local
assignment and a new session. The CLI prints the review without sending it.

## Linking a task on a new installation

When the destination has the correct project binding but no local task,
the trusted supervisor can pass the live result of `receiveEncrypted` to
`registry.linkTransferredTask(registrationId, receiver)` before claiming.
This API accepts only the original receiver object. It checks consent,
controller generation, expiry, directory identity, live policy and a
matching Git checkout (clean by default, or the exact reviewed changes below). It checks consent and policy again before
commit. A changed or unverified checkout requires manual reconciliation.

The transaction inserts the task UUID with a generated label and a receipt
bound to the exact reviewed document and checkout. Retrying the same delivery
before any local changes returns the existing link. A different document,
existing task, conflicting history or previously submitted command requires
review. Neither source notes nor verification results are copied. A receipt
cannot be used to reconstruct a session or to acquire a claim.

The comparison still requests local verification. Review the selected goal,
unresolved items and next steps, check the code independently and record a local reassignment
to the selected provider using the returned `verificationId` as the new
event ID. Do not reuse the source event ID. Repeated delivery of the same
document returns the same verification ID before evidence is recorded.
Preserve any conflicting local event. The
supervisor must still check current permissions, both outboxes, applicable
history, source exit and exclusive ownership at claim and launch time.
Source and destination both flag a retained or active local run on the
selected task in any checkout, or any task in the selected checkout. This
includes runs outside the latest 50 shown in history. A different task in
a separate checkout can proceed. The receiver repeats this check under
the workspace reservation lock. The CLI comparison remains read-only.

Run `node --test tests/resume-transfer.test.mjs` to exercise isolated
registries and Git clones with one shared claim authority. A fixed process
reads a synthetic file in the destination. No provider session is started.

## Claim and launch on the receiving host

Await both `receiver.start()` and `receiver.launch(attempt, spawn)` for
encrypted transfers. Each checks the current checkout, receipt, newest
verification event, provider, selected goal, unresolved items and next steps. The registry
holds its SQLite transaction only for the synchronous decision after Git
inspection. This cannot prevent edits by an external editor. The trusted
supervisor still supplies current snapshots, permission and queue state.

Supply a repeatable approval lookup for the exact reviewed bytes. The sender
and receiver check it again after inspecting current state, before sending
the handoff or launching a writer. Patch delivery and restore also recheck
approval after permission lookup. If approval is withdrawn during the final
restore check, the temporary checkout is removed.

The spawn callback must be synchronous. Immediately before calling it the
receiver reserves the physical workspace in the destination runtime store.
After reservation the receiver checks approval, permissions, source exit,
the current event, both queues, checkout evidence and expiry again. If new
unsent records block launch, reconcile both queues and cancel the attempt.
Confirm that no process is running before releasing the reservation.
Local execution and file changes using that store will see the reservation
even if the launch reply is lost. A process started outside this runtime
does not participate. All local clients must share the same state directory.

On an uncertain result, reconcile the process tree for that exact attempt.
Revocation alone leaves the reservation in place. Report a confirmed exit
with `receiver.stopped(attempt)`. The supervisor validates the attempt before
releasing its workspace. If cleanup is interrupted after exit confirmation,
repeat the same call with the original receiver or a receiver reopened
from the same authorized envelope. A repeated cleanup cannot unlock a
subsequent local job. Never clear a reservation based on elapsed time.

## Selected text changes in the runtime API

1. On the source, call `reviewPatch(directory, paths, scope)` in
   `packages/runtime/src/transfer-patch.mjs`. Review **the entire contents**
   of every selected file, including unchanged lines. Keep these bytes private.
   An unchanged line may contain a secret. Approval covers the exact document,
   including the realm, project, source checkout, both hosts, task, event,
   expiry, commit and change digest. `deliverPatch` checks consent and rereads
   the files before dispatching the signed, encrypted envelope.
2. On the receiver, supply independently approved scope, commit and digest to
   `restorePatch`. Provide a trusted, clean local repository at the same HEAD
   and a private parent outside it. Restoration creates a new shallow local
   clone with no origin. It leaves the original checkout untouched. Failed
   validation triggers cleanup of the new directory. The caller owns cleanup
   after success, including the Git objects containing the replacement text.
3. Register that directory under the same logical project with its own
   checkout ID. Review and approve the transfer ticket separately. Supply
   `patchPaths` explicitly to the source task preview and receiver authority.
   The receiver checks the digest again at linking, claim and launch. Restoring
   files grants no execution rights. Keep other writers out during these checks.

Select every Git-reported change. Only unstaged edits to existing regular UTF-8
files are supported (32 files, 64 KiB total encoded document). Selected paths
allow ASCII letters, digits, underscores and precomposed Hangul syllables,
with spaces, dots and hyphens after the first character of each component.
Use at most 240 UTF-8 bytes per relative path. For example,
`문서/인계 기록.md` must match Git exactly. Decomposed spellings are not
rewritten. If another tracked path overlaps a selected file or parent under
NFC normalization, lowercase comparison or trailing dot/space removal, review
the conflicting paths manually. This check does not emulate every filesystem. Ignored untracked files stay behind. Staged changes, missing files,
mode changes on POSIX, hard links, NUL bytes and conflicts require manual
reconciliation. On POSIX, preview and patch checks compare the Git executable
bit even if the checkout sets `core.fileMode=false`. This includes tracked
files outside the selection and the clean base used for restoration. These
checks do not change Git settings. Restoration also rejects trees with
symlinks or submodules.
This API has no automatic CLI or network delivery. Test with synthetic data
using `node --test tests/transfer-patch.test.mjs tests/resume-transfer.test.mjs`.

### Local CLI comparison

Before recording a handoff, run the following in a private terminal on the
source. Use a linked registration and list all modified files.

```sh
printf '%s\n' '{"paths":["file.txt"]}' | organis project patch-digest "$REGISTRATION_ID" --json
```

Set `REGISTRATION_ID` to the local registration ID before running. The result contains only `commit`
and `changes`. Record both in the verified event passed to `project record-memory`.
A digest alone does not verify a test run. Keep files unchanged while testing
and recording. Repeat the digest check after testing and discard stale results.

To compare the current files with that event, add `--selected-patch` to
`project resume-preview` and pipe the same paths object. Without that flag,
uncommitted edits still require reconciliation. A match leaves checks for
pending records, permission and exclusive ownership in place.

In the preview, `recordedCheck` is the saved result, never a new test run.
If `codeIssue` is `unchecked-patch`, no explicit comparison has taken place.
If it is `different-patch`, the selected edits were compared and differ.
A clean checkout with a saved patch reports `missing-patch`. The reverse
case reports `local-edits`. Preserve both versions before reconciling.
The comparison describes only the local checkout, even for a remote target.

Add `--selected-patch` to the normal `project review-transfer` command and
pipe `{"paths":["file.txt"]}` on stdin. The source event must already record
the matching change digest. For `project compare-transfer --selected-patch`,
pipe a JSON object with the independently chosen local `paths` array and
`document` containing the exact review string without the terminal newline.
The exact review string and compact `{"paths":[...]}` selection each have
a separate 64 KiB UTF-8 limit. Only the combined comparison wrapper can
use up to 193 KiB to accommodate JSON escaping and framing. Use compact
JSON. Do not reformat the document or include its terminal newline.
Both commands read local
changes without sending or applying files. A `same-changes` result describes
content only. Resolve other blockers and obtain separate approval.

## Supervising a transferred process

For an encrypted endpoint, configure one trusted `supervisor` on
`transferAuthority` instead of supplying a separate exit verifier. Its
synchronous methods are `launch(normalizedRequest, attempt, grant)`,
`requestStop(command, attempt)` and `verifyExit(normalizedRequest, attempt)`.
Call `receiver.launch(attempt)` without a callback. The supervisor must
choose the executable and environment locally, treat the grant as data,
track the entire process tree and keep tracking it if the launch reply
is lost. Never accept exit assertions or process IDs from the sender.

Channel revocation requests cancellation. Network loss by itself does not
revoke the channel. A local supervisor must keep the reservation while
disconnected. After termination call `receiver.stopped(attempt)`. The
authority releases the checkout only after checking exit evidence. If the
channel was revoked before launch, the same authority can confirm that the
cancelled attempt never reached the supervisor. A new authority cannot
infer this from the database. Reconcile unresolved attempts before reuse.

The bundled transfer fixture runs a fixed child and grandchild and never
opens a provider session. It tests process ownership and cancellation only.

## Concurrent local handoff rehearsal

Run `node --test --test-name-pattern="opposing processes" tests/resume-transfer.test.mjs`.
Two Node processes use separate temporary working directories and homes, with
a single local SQLite authority. Each requests the same task in the opposite
direction. The winner writes a synthetic launch marker, drops IPC and stays
alive. The test reconnects, requests cancellation and verifies that a different
attempt ID or mere process termination cannot release the task. Confirming the
exact exit allows the other direction to claim it.

This uses synthetic local tickets and a test clock. It exercises neither
network delivery nor real provider accounts. Do not put the SQLite file on
a network share or copy its state into separate live authorities.

### Lost acknowledgement and return handoff

Run `node --test --test-name-pattern="encrypted loopback" tests/resume-transfer.test.mjs`.
A temporary HTTP server on the loopback interface receives an encrypted
synthetic request. It drops the connection after the child and grandchild
are ready. Replaying the same packet on a new connection must leave one
launch. A return handoff stays blocked both while the first writer runs
and after it exits until the supervisor confirms that exact attempt.
The reverse direction then starts and stops its own supervised process tree.

The HTTP handler and its 409 response belong to this test only. Both
checkouts share a local authority. This rehearsal does not exercise a
deployed relay, two physical machines, or provider credentials.
