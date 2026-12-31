# Local project links

Start with trusted Git checkouts registered with `organis project add`.
Choose a UUIDv4 for the realm. Give the second checkout the project UUID
returned by the first command.

```text
organis project new-project <registration-a> <realm-uuid>
organis project link-checkout <registration-b> <realm-uuid> <project-uuid>
organis project new-task <registration-a> "Review changes"
organis project new-task <registration-b> "Verify changes"
organis project link-task <registration-a> <review-id> <verify-id> predecessor
organis project history <registration-b>
organis project unlink-checkout <registration-b> <checkout-uuid>
```

Links are explicit, local metadata. The host ID identifies this registry.
Use separate state directories on different devices. Do not copy a live
registry or use an identifier as a credential. Removing a link preserves
the task graph. A changed directory fails inspection. Registering a
replacement invalidates its old link and requires a fresh checkout ID.

Edges point from parent to child, prerequisite to dependent, or original to
derived task. All three participate in one cycle check. The CLI history
command and Desktop's **View local task** read the selected checkout's notes,
the linked project graph and up to 50 recent linked runs. They do not
read sibling checkout notes, start an agent or grant access. The task
field in a Markdown note is untrusted and never creates a link.

In Desktop, select the registered checkout and expand **Project tools**.
Use **View local task** to check the branch, commit and working changes.
Use **View folder history** for local guide names and saved handoffs.
Collapsing the tools or locking the screen clears these previews, the
session query, device details and the updates panel. Reopen the tools and
request a fresh view. Clearing a preview does not delete saved records.

An explicit CLI Codex run can include `--task-id <uuid>`. The task must
already belong to the selected registration's project. The creation event
stores the binding in the run transaction. Each new run has an independent
attempt ID. A recorded Codex turn provides a local thread identifier.
CLI runs use ephemeral threads by default. To retain a local thread, start a
linked task with `--keep-session`. Use `--resume-run <run-id>` for the latest
completed saved attempt in the same checkout. The session directory, history
and launch check use local insertion order even if the system clock changes.
CLI and Desktop resume checks look up the selected task's latest attempt
even when other tasks fill all 50 slots in recent project history. They still
check for other writers across the checkout and for the task in other checkouts.
A newer attempt supersedes the old one even if it fails or uses an ephemeral
thread. An outstanding ownership claim, incomplete local session record or
ambiguous turn prevents reuse. The account and provider thread must still
pass live checks at launch. The preview offers `new-session` when local reuse
is unavailable. Neither route authorizes execution. Runs
without a binding remain outside the project history. Reusing a directory,
a branch, a commit or a command ID cannot attach an old run to a new task.

In Desktop, select the reference task in **View folder history** and expand
**Check how to continue the selected task**. Choose Codex or Claude and
leave the destination empty for this device, or enter a known target host
UUID. **Preview only** compares local state and lists checks still needed.
No target is contacted. The UUID does not establish trust or prove the
destination exists. A local session candidate still needs provider validation.
Refresh after changes to Git or active runs. This panel cannot grant write
access, transfer evidence, start a provider or copy login state.

Only inspect trusted local worktrees. Note reads reject links, multiple
hard links, oversized files and detected replacements. POSIX opens request
nonblocking and no-follow flags where available. Filesystem metadata
checks cannot guarantee confinement against an adversary controlling the
parent directory. No remote synchronization or runtime migration is enabled.

## Verification across worktrees

Linked worktrees share task history. A passing check applies only to the host and checkout
that recorded it, even if two worktrees have the same commit and patch. A reassignment
to Codex or Claude also requires that provider during transfer review. After relinking,
or for older notes without a recorded location, run the checks again and record a new
event ID in the selected checkout. Replaying an old event cannot change its origin.
The local registry keeps this binding outside the shared note.

For a received transfer with a legacy verification, reopen the same authenticated
envelope before claiming the task. Call `linkTransferredTask(registrationId, receiver,
legacyEventId)` with the exact latest unbound verification ID. The result reserves a
fresh ID. If the reply is lost, repeat the request with the old ID before recording
the new check. Run the checks in the destination and use the returned verification ID
for the new assignment. An expired approval, existing claim or newer local decision
requires reconciliation. Renewal never starts a process or changes the original note.

## Offline history and devices

Use `organis project record-memory <registration-id> <task-id>` with one
reviewed JSON event on stdin (at most 64 KiB). See the example in
`tests/project-links.test.mjs`. The event is stored locally in plaintext.
Exclude secrets and transcripts. Retry the same event ID with identical
content after an interruption. Use a new ID for a correction. Read the
summary with `project memory` and inspect a specific event with
`project evidence`. Commands in evidence are display text only.

Use `project devices` to inspect the linked realm. Registration, renaming,
pairing, retirement and re-registration change local metadata only.
For rename, pairing, retirement and re-registration, pass the registration
you reviewed in `project devices` as `--generation N`. Omitting it targets
generation 1 only. For example, after re-registering generation 1, review
the new registration and pass `--generation 2` to pair it. This prevents
stale requests from modifying a later registration. The number does not
authenticate a device, and pairing issues no credentials.
No credentials are issued and no remote jobs are dispatched. A stale or
missing observer report does not establish that a device can accept work.
Desktop reads saved snapshots without starting a listener. While the device
panel is open, it rereads the local registry two seconds after each successful
read. This does not contact a device or refresh its last response time.
The panel clears after one minute, on focus loss, lock or project change,
or if a read stalls for five seconds. Late replies cannot reopen it.
A read error replaces previous details and stops automatic refresh.

Run `node --test tests/{project-links,task-memory,fleet,desktop-handoff}.test.mjs`
on macOS. Run `node scripts/smoke-project-links.mjs` on macOS or Windows to
exercise two worktrees at the same commit in a temporary Electron profile.
The launcher waits for Electron to exit before removing the profile.

## Recall saved decisions

In Desktop, open **View folder history**, choose a reference task from the
recent folder entries, then enter keywords and select **Search project**.
Select a summary range to search up to 256 candidates at a time. Changing
the range clears the preview without running a search. Changing the query or
hiding a result resets the range to the first page. Related
tasks can appear without a keyword match. Other results require all query
words. The compact JSON budget is 8192 bytes. Each result shows the source
IDs. Choose **Read evidence** on a result
to read its complete recorded goal, decision, rationale, status, verification
result and unresolved items. This explicit detail view is outside the search
budget. It does not include file paths, commands or suggested next steps.
Before opening, Desktop repeats the scoped search and requires the same
event and task on the same page. No command, provider or remote vault
is invoked. The query stays in the current window and local IPC.

**Hide result** excludes that event from later searches for the same
reference task in this open panel. The exclusion applies before the byte
budget and when reopening evidence. Changing keywords clears the results
but keeps the exclusions. **Restore hidden results** clears the list
without revealing anything until the next search. Switching reference
tasks or closing the panel forgets the list. Up to 256 events can be hidden.
This does not remove a task link, delete evidence or affect CLI searches.

Closing the history,
switching projects, losing window focus or receiving a lock or suspend signal
clears the panel. While open, the history with search controls checks the
checkout, session withdrawal version, newest handoff and task links every
two seconds. It clears on a change and closes after
one minute. These checks do not erase previously copied text. Use the CLI
for manual selection of individual historical events.

Run `organis project recall <registration-id> <task-id>` with one JSON object
on stdin. For manual selection, supply a nonempty query, a byte budget and a
`selected` array of event UUIDs from the linked project. To search once without
selecting events, use this input:

```json
{"query":"retry after disconnect","byteBudget":4096,"automatic":true}
```

To find a previous failed check after a successful retry, opt in for one query:

```json
{"query":"retry after disconnect","byteBudget":4096,"automatic":true,"latestFailure":true}
```

This selects the newest event with a failed verification per task before
ranking. It may search back through the task history. The usual related-task
and keyword rules still apply. The preview marks these hits with
`reason.latestFailure`. If a newer record exists, `reason.superseded` is true.
Check the current evidence before acting. A later record alone does not prove
a fix. Dismissing a hit hides that task's failure for this query without
falling back to an earlier failure. Manual event selection cannot use this mode.

The default automatic search considers up to 256 summaries, one latest event per task,
preferring the current task and up to 255 distinct direct neighbours. Multiple
edge types to the same task count once, ordered by the newest link. Each
lookup rebuilds the candidate list from live tasks and event sequence numbers.

For older candidates, repeat the automatic query with `"candidatePage":2`.
Pages 1–16 each cover up to 256 candidates after dismissals and before keyword
matching. An empty preview can still have matches on a later page. Each request
ranks only its own page and applies its own byte budget. Keep the same filters
and restart at page 1 if tasks or links change. Manual selection by event ID
does not take a page number.

No additional summary cache or cleanup service is required. Earlier events,
including those referenced by a branch or merge, stay in the append-only
journal for manual selection. Orphaned events cannot be recalled by ID.
Manually selected older events carry `reason.superseded` and
`reason.previousVerification`. Their original result does not count as a
current pass or increase their rank. No newer event content is added.
Use `dismissed` to exclude event UUIDs from this invocation. Automatic
search first picks each task's latest event, removes hidden events, then
takes up to 256 candidates. This frees space for another task without
bringing back an older decision from the hidden task. Manual selection
still inspects only the requested IDs. The budget measures compact UTF-8 JSON bytes
of the returned list, from 2 to 65536. It does not estimate model tokens.
Review the summary and its evidence before reuse. No provider is called.
Goals over 384 Unicode code points and decisions or rationales over 640
are replaced with an ellipsis as a whole. See `reason.omittedFields` and
open the original evidence to read complete conditions. The same primary
query matching rules apply to omitted fields and omitted open items.

For saved events with open items, the reason includes `unresolvedCount` and
`omittedUnresolved`. The excerpt contains only consecutive complete items
that fit within 320 Unicode code points including separators. When the next
item does not fit, the remaining items still match primary query words
locally. A word found only outside the excerpt sets `reason.matchedOmitted`
to true. Alternatives and expansion do not search these omitted items.
No second excerpt or persistent keyword index is created. Open the original
event for the complete list. A passing check does not clear open items.

For multilingual projects, supply your own alternate search terms for one
automatic query. For example:

```json
{"query":"빌드 지연","automatic":true,"byteBudget":4096,"matchAll":true,"alternatives":["build delayed","build timeout"]}
```

By default any primary word can match. With `matchAll`, all primary words
must appear in one record, in any order. Each alternative always requires
all its words. Up to four alternatives are allowed, each up to 128 UTF-16
code units and 16 distinct words. The matching alternative appears in
`reason.alternative` and counts toward the budget. Direct task links still
qualify independently. Alternatives are local filters over already fetched
candidates. They do not expand the candidate window or invoke a translator.
Strict matching suppresses optional model expansion in embedded previews.
Use the [guided search checkpoint](cutover-parity.md#local-project-summary-search)
when comparing these options across clients.

Use `node tools/recall-benchmark.mjs` for the default and add `--guided` to
measure strict matching with one supplied translation. Compare missed
records as well as false positives. A strict search can miss a related
record containing only part of the query.

Embedded previews can opt into `followTask: true` with automatic strict
matching and no manual selections. A displayed result matching every
primary term in visible text can surface a later-tier record for the same
task. The second record must share a visible query term and another word
of at least three code points containing a letter. Its `reason.contextEvent`
identifies the earlier result. Context hits rank after direct hits within
a tier and cannot expand the search again. This is a heuristic. Common
words can still match unrelated decisions. It never merges the records.
The one-tier CLI and cutover comparison do not enable this option.

Run `node tools/recall-benchmark.mjs --guided --follow-task` to compare
this option against the unchanged strict and default searches.

For embedded previews, pass the permission signal to `recallPreview`.
Each reader receives a separate `signal` in its request. Forward it to the
underlying operation. Locking, revoking permission, clearing the preview,
dismissing an item or replacing the search aborts the outstanding read.
The preview stops waiting and discards stale results and errors. An adapter
that ignores cancellation may still finish its own work. Manual selection
stops before opening another source once all non-dismissed choices are in
the result. The one-shot CLI uses only the local project summary reader.

## Inspect local updates

Open **View updates** for a linked project in Desktop. Opening the inbox checks
up to 100 recent terminal read-only runs linked to this registration and
checkout. It never sends a system notification for these local results.
**Mark read** records a local read receipt. It does not approve a request.
Switching projects closes the panel. Sibling checkouts have separate inboxes.

## Start with a folder

In Desktop, select a linked project, enter a checkout-relative folder under
**Recent work** and choose **View folder history**. The CLI equivalent is
`organis project brief <registration-id> src/feature --json`. Use `.` for the
whole checkout. From inside the selected checkout, run
`organis project brief <registration-id> --here --json` to use the physical
working directory instead of typing a relative path. Use the same directory
for `--review` and `--open`. The CLI refuses a directory outside that checkout
and never selects another registration automatically.

The tree lists the local AGENTS.md and CLAUDE.md files at
each level from root to folder. It neither reads their contents nor searches
siblings. Use the separate guidance command for global and area-level paths.

The ten most recent matching tasks are selected from the linked project's
recorded handoffs using exact, case-sensitive file path prefixes. An event
without files appears only at the root. An older matching event can have a
newer decision elsewhere. For details in the same folder, request a review and
explicitly select one entry. For example, in a POSIX shell with jq:

```sh
review=$(organis project brief "$registration" src/feature --review --json)
printf '%s\n' "$review" | jq '.entries | to_entries[] | {index:.key,title:.value.title}'
# After reviewing the list, set index to the zero-based entry you chose.
printf '%s\n' "$review" |
  jq -e --argjson i "$index" '{folder,stamp} + (.entries[$i] | {taskId,eventId})' |
  organis project brief "$registration" src/feature --open --json
```

The CLI and desktop recheck project history, ancestor directory identities
and local guide metadata before and after opening the selection. Use the
folder-specific `stamp` for opening a handoff. The separate `historyStamp`
is for project-wide summary queries. Desktop also checks open folders with
no saved handoffs every two seconds. Adding, replacing, removing or touching
a guide along the selected path can invalidate the preview. Sibling guides
do not participate. These checks use filesystem metadata without opening
guide contents. Refresh after changes. The version is a freshness
check, not authorization. Both return the saved verification result without
the command. For an intentionally unfiltered event use `organis project
evidence <registration-id> <task-id> <event-id>`. The overview reports `unresolvedCount` and `hiddenSteps`. It hides
all steps when a newer handoff exists, an open item remains, there are more
than three steps, or a step or decision exceeds 384 Unicode code points.
An oversized decision is null with `decisionOmitted` set to true. Recorded check results refer to the saved event. No checks run here.

In the desktop folder history, choose **Show handoff** for the full decision,
rationale, unresolved items and next steps. The app checks that the event
still matches the folder before opening it. Only the file list is filtered by
folder. Free text may discuss other work. Hiding the handoff clears the details.
Leaving the window clears the folder preview and invalidates pending reads.

Use trusted local checkouts only. Extra path policies, directory aliases,
nested repositories and linked guidance files are refused. This preview
does not create, edit or distribute guide files or grant agent access.

### Recovering remote updates

For an explicitly watched remote attempt, the trusted producer supplies the
last sequence number to `repair(ids, through, readPage)`. Number events from
one within each attempt. Never use the global journal sequence. The receiver
saves the maximum announced number before fetching. When a newer event is
known to be missing, previous approval links stop working immediately.

Once the receiver observes an approval expiry, it remembers that fact for
the specific owner, run, attempt and sequence. Setting the clock back or
restarting cannot reopen the old ticket. Older delivery records marked
expired also count. A clock set too far ahead can therefore retire an
approval early. Request a new event rather than reusing its sequence.
Only observed expiries are retained. The producer must independently check
authorization and deadlines before accepting any decision.

On reconnect, call `resumeRepairs(readPage)` on the same scoped alert outbox.
Each pass requests one missing range per attempt, up to 100 events each.
Repeat while making progress. Back off after a failed pass. Successful pages
remain saved even if a different attempt is offline. Permission loss stops
the pass. A scope denial from the transport is reported with a generic
message, without the remote endpoint or exception details. Opening a ticket
also checks that the notice is currently eligible for delivery. If the clock
moves back before the deadline, a hidden unconfirmed notice stays unread
until it becomes eligible and the user opens it again.

The outbox waits up to 10 seconds per page in both repair methods. Set
`repairTimeoutMs` on the outbox to change this limit. The adapter must
authenticate announcements and should pass the signal from
`readPage(request, {signal})` to its transport. A timeout aborts the signal,
discards late results and leaves the missing range available for retry.
A transport that ignores cancellation may keep running in the background.
No background transport or OS notification permission is enabled
by this API. Local desktop journal entries are excluded.

### Checking evidence before resuming a reassigned task

A controller that already has permission to read a task can call
`registry.resumeEvidence(id, {realmId, logicalProjectId, checkoutId, taskId, eventId, assignee})`.
Supply the destination binding and the approved event ID independently of
the checkpoint. The method reads the newest manual event for this task.
It returns the task and event IDs, decision and commit when the event
still assigns work to this successor, records a passing check and matches
a checkout with a complete index. By default it must be clean. Supply
`patchPaths` only for [reviewed changes](transfer-review.md#selected-text-changes-in-the-runtime-api)
matching the recorded digest.

If the event has outstanding items, review the full list in the original
record. Supply it as `reviewedUnresolved` in the options above. Omitting,
reordering, editing or reusing an outdated list rejects the decision.
A successful read includes those same items under `unresolved`. For an
empty list the earlier response shape is unchanged. This comparison checks
consistency only. The controller must establish who reviewed the original.
Never substitute the output of a summarizer. Treat the decision as data.
This check does not grant execution permission or freeze the worktree.
A passing check is a statement recorded by the author.

If the check fails, keep the ticket pending and review the current assignment
and checkout before attempting recovery. Never select a newer event silently.
Recheck evidence in the successor before using the saved state. If the worker
has already launched and cannot confirm evidence, reconcile its exit before
authorizing another attempt.

Run the synthetic rehearsal from the repository root with Node 24.22.2.

```sh
node --test --test-name-pattern='one task from evidence|fresh controller|resume requires' tests/mobile-lab-restart.test.mjs tests/worker-recovery.test.mjs tests/run-memory.test.mjs
```

The source records a partial sum and checkpoints an evidence reference on a
critical pressure sample. The supervisor observes the controller process exit.
A second controller refuses unrelated exit evidence, project and event IDs,
then launches a successor worker once. The worker retrieves the original
decision and continues from step five. The test forwards only numeric results
for a signed QR review on the same task and reads the answer over loopback.
Two local processes share a temporary filesystem. Pressure is injected and
the reviewer is deterministic. The test does not exercise physical device
loss, production transport, a live model, or the phone UI.

### Registering collection recipients

The trusted controller must pin the recipient list before it can use
`ProjectRegistry.authorizeCollection`. Existing installations without a
pin must complete a separate pairing review. No automatic enrollment
occurs. Keep this operation out of renderer IPC and import handlers.

```js
await registry.pinCollectionRecipients(id, {
  checkoutId, syncSpace, epoch, recoveryFingerprint,
  recipients: [{deviceId, generation, fingerprint}]
});
```

Each fingerprint is the lowercase SHA-256 hex digest of a public key's
SPKI bytes. Compare each key to the expected fingerprint and device identity
through an independent authenticated channel. Never trust a fingerprint
provided solely by the incoming project. Keep the recovery key separate.
The controller must verify its custody independently of the device list.

Use one through 32 distinct paired agents in the same realm and controller.
An execution-only device cannot be a recipient. Pairing is scoped to the
project, checkout and sync space. Record the entire set in one transaction.
Re-registering a recipient requires explicit review of the new generation.
Changing membership or the recovery key requires a higher epoch. In one
controller registry, checkouts of the same realm, logical project and sync
space must agree on the device-to-key mapping and recovery fingerprint at
a given epoch. Raising the epoch invalidates older grants across those
checkouts. It does not authorize a sibling checkout. Review each separately.
Detaching a checkout preserves the highest observed epoch.

If old checkouts disagree at the latest epoch, collection stays disabled
until a new epoch is reviewed and pinned. Independent sync spaces and
other controller databases do not share this check. This operation neither
rotates vault keys nor removes access to previously shared data. For a lost key, complete
the separate revocation and rotation procedure.

The registry checks the incoming key set and pairing before requesting
consent and rechecks membership on continued use. The lower-level
`collectionGrant` helper alone cannot enforce registry pairing. Never
expose it as an alternate entry point.

### Checking a second registry before collection

Use a single designated status authority for the realm. Pin its public
key independently on each client. Keep the signing key on the authority.
Authenticate callers and protect the transport before forwarding a
query to `answerCollectionStatus`. Do not fall back to a local answer
when a remote authority is unreachable.

Status v2 adds a per-query digest covering the logical project, sync space,
epoch, recovery fingerprint and sorted recipient device/key pairs. Local
device generations are checked against each registry separately. The
authority needs a linked checkout with the same approved recipient set
and a live agent pairing for the approver. It checks this before and after
signing. The query discloses the realm and approver fingerprint. Keep it
out of logs. Upgrade both ends together. There is no v1 fallback.

The registry checks status around initial approval and during monitoring.
The desktop writer requests another fresh answer after each affirmative
message decision. Requests run sequentially. A pending background poll
cannot stand in for a later decision. An offline or mismatched authority
stops the current session. Review and pin new recipients independently,
then start a new session. A mismatch does not enroll new keys, copy an
approval or permanently mark the approver as lost.

This is a point-in-time check. It cannot make a remote change atomic with
a subsequent local write. Use a separately authorized transport for real
devices. The loopback tests cover two isolated databases on one host.

### Optional mutually authenticated status transport

The trusted Node controller can import `collectionStatusServer` and
`collectionStatusClient` from `packages/runtime/src/collection-transport.mjs`.
Both require explicit CA certificates, a local certificate and its private
key. Supply credentials from the controller's secure storage. Keep signing
keys separate from TLS credentials and never expose either to the renderer.
Pair the SHA-256 fingerprints of the leaf certificates (DER, lowercase hex)
through an authenticated channel.

```js
const server = collectionStatusServer({
  realmId, credentials: serverCredentials,
  authorize: ({realmId, clientFingerprint, approverFingerprint}) =>
    policy.isActive(realmId, clientFingerprint, approverFingerprint) === true,
  answer: query => registry.answerCollectionStatus(realmId, query, signingKey)
});
const requestStatus = collectionStatusClient({
  realmId, credentials: clientCredentials, host, port, serverFingerprint
});
```

The server starts unbound. Its owner must explicitly select a permitted
interface, handle listener errors and close the server on shutdown.
Use a synchronous policy that checks the current device, realm and
approver mapping. The server checks it before signing and again before
replying. The client verifies the server certificate and host name, then
checks its pinned fingerprint before sending the status query. Pass
`requestStatus` directly to `authorizeCollection`. The registry still
verifies the authority's signature independently.

This protocol uses one request per TLS connection with ALPN
`organis-status-v2`. It does not carry message content or public-key
enrollment requests. Stop on transport errors. Never retry over plaintext.
The integration tests use the OpenSSL CLI to generate disposable
certificates, bind only to loopback and remove the temporary files.
No real device credentials or background listeners are configured.
