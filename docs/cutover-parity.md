# Read-only comparison before switching writers

Use the local cutover authority and two trusted synchronous readers.
Each reader must independently authenticate its client, pin a consistent
snapshot, verify the source journal position, and return a plain data object.
The requested checkpoint is a filter, never evidence that the reader is current.
A reader must reject a missing source or a partial page. It must not simply
copy the requested checkpoint into stale data. This module cannot prove
provenance or detect records omitted by both readers.

Return source (legacy or organis), realmId, logicalProjectId, feature, epoch,
revision, complete, count and rows. Use the source's total count and complete
flag. Each row has a stable common id plus exactly the following fields:

| Feature | Fields |
| --- | --- |
| control | state and sequence |
| search | zero-based rank and contentDigest for the same query |
| handoff | sequence and contentDigest |
| skills | version and manifestDigest |
| approval | decision and inputDigest |

Use the same logical IDs and canonical content encoding on both sides.
Use lowercase SHA-256 hex for digests. No raw commands, file paths or
message bodies belong in the comparison. The maximum is 100,000 rows per
view. Each comparison covers one feature. Keep results local.

Call readParity(authority, scope, readLegacy, readOrganis). A mismatch,
exception or blocked result must stop the switch. An equal result does not
authorize a switch. After separate authorization, pass the returned snapshots
to authority.change. Re-read both views for rollback. Both clients must
consult the same authority for every mutation.

Run node --test tests/cutover*.test.mjs on Node 24. The synthetic readers
exercise comparison and simulated writer changes only. Live client adapters,
authentication and source-side journal consistency remain external.

## Offline SQLite reader

Use offlineReader from cutover-reader.mjs only with independently trusted
offline copies. Never add the test tables to a live runtime. The trusted
snapshot producer must persist one parity_checkpoint row per project and
feature together with the corresponding rows, from one consistent read.
See tests/cutover-reader.test.mjs for the exact SQLite schema. Use unique
snapshot IDs and compact JSON.stringify objects in parity_rows. A snapshot
is bound to one host. The caller pins source and hostId for each reader.
A query-only connection reads header and data in one SQLite transaction.

For the Organis control view pass nativeControl:true on an offline Store
copy with a trusted checkpoint header. Set position to the global maximum
event sequence at capture (zero for an empty journal). The reader checks
the runtime schema, reads runs through their run_created bindings, and
compares run ID, exact state and latest event sequence. A predecessor
must export the same run IDs and event numbering. This view covers only
runs bound to the selected host, realm and project. It does not migrate
unbound legacy runs. Retained ownership requires separate reconciliation.
A missing header, stale journal or inconsistent declared total blocks
comparison. No reader issues new checkpoints or authenticates their origin.

For a native Organis skills view supply skillTarget instead of nativeControl.
Use a dedicated offline pack database copy and pin deviceId (also hostId),
tool, OS, tool API and the trusted public key on the reader. The checkpoint
snapshot is the SHA-256 hex digest of the complete signed bundle, position
is the installed version and total is one. The predecessor must use the
same manifest encoding, compact JSON with the original signed field order,
and SHA-256 of the manifest alone for manifestDigest. The version is a
decimal string. This reader supports the single reviewed fixture pack.
An empty inventory, unknown slot, incompatible target, invalid signature
or different projected items stops comparison. Slot checks are scoped to
the provisioned device and tool. A match says nothing about installation
in an external provider's files. Keep both snapshots and the underlying
installations frozen until a separately authorized change is complete.

The native reader now expects a CLI profile by default. It checks that the
single profile row matches the independently provisioned device and public
signer key, including when returning to the previous client. Missing or
conflicting metadata stops review. For a standalone runtime fixture created
without a CLI profile, explicitly set `skillTarget.profileKind` to
`store-only` in the trusted host. That mode rejects a database containing a
profile. Never infer this setting from the snapshot or retry in that mode
after a failed CLI check.

After an interrupted installation, [recover the private profile](skill-pack.md#after-an-interrupted-installation)
before freezing copies. Compare the installed version and digest with the
independent record and create fresh checkpoints. Recovery alone cannot
resolve an uncertain command. Confirm its outcome through the original
writer before requesting a new switch.

For the offline skills rehearsal, use
`switchOfflineSkills(authority, scope, {legacy, organis, digest, target}, approve)`.
Both sources need an absolute SQLite file path in `file` and a trusted
`hostId`. Provide the pinned `skillTarget` on `organis`. Obtain `digest` from
the independently reviewed signed package. The [pack comparison](skill-pack.md#compare-profiles-against-the-same-selection)
can help check this selection. A matching CLI report does not grant approval.

The helper compares both copies before asking for a synchronous decision.
The host must show the project, tool, package digest and direction to the
reviewer. Only literal true approves. The helper reads both copies again,
checks for intervening SQLite commits and file replacement, and asks the
journal to change writers only on an exact match. Use fresh checkpoints and
a separate decision for rollback to `legacy`. A rejected change leaves the
writer unchanged. The host must still prevent writes to the source copies
until commit. The observer cannot lock independent stores atomically.

For explicit Organis task handoffs use nativeHandoff:true with a trusted
project journal snapshot. Set total to the number of task_memory events in
the realm and project, and position to their highest seq (zero if empty).
The comparison sequence is the one-based project-local order. Gaps used by
other projects do not affect this order. For each event compare its UUID
and SHA-256 of compact UTF-8 JSON encoding the following array:

    ["handoff-v1", taskId, taskTitle, canonicalEvent, orderedParents]

Use the persisted canonical event object and the origin's ordered array
of taskId/eventId pairs on the deriving event only. Otherwise use an empty
array. Each parent must be an earlier event in that project with a matching
derived edge. A title change or reordered merge changes the comparison.
The view covers explicit events, not inferred run evidence or unrelated
graph edges. Do not publish the local comparison data. Snapshot creation
and predecessor normalization are separate trusted operations.

## Local execution approvals

Supply claimTarget with the trusted realmId, logicalProjectId, target
(the header hostId), controller, generation and the complete list of
original requests from an independent authenticated source. Use a dedicated
target for one project and controller generation. The authority does not
record a project ID on each claim. Do not infer a project from a task name,
filter a shared target to obtain agreement, or reconstruct missing inputs
from the snapshot. Set position to the controller generation and total to
the number of requests. The reader hashes each original request at setup
using the same field order and generation as localClaims.

The comparison covers final request decisions. A finished claim with a
recorded attempt maps to approved. This says nothing about successful
execution. Rejected maps to denied. Expired, cancelled and revoked remain
distinct. Cancelled covers both pre-launch and confirmed post-claim
cancellation. A pending approval, an unused approval, an active attempt,
an outstanding cancellation or a retained writer blocks comparison. This
adapter does not inspect provider prompts or mobile biometric approvals.

## Local project summary search

Use await readSearchParity(authority, scope, {legacy, organis, request})
for a native Organis summary search. Each endpoint pins file and hostId.
The request specifies taskId, query and byteBudget plus either automatic
mode or explicit selected event IDs. dismissed IDs are optional. No query
expansion, provider call, conversation reader or vault access occurs.

Keep both copies frozen until the switch decision. During asynchronous
ranking the reader holds one extra read-only connection per file. It checks
file identity and SQLite data_version again before returning a comparison.
An observed commit, even to unrelated rows or followed by a compensating
commit, invalidates the result. Capture fresh copies and compare again.
These checks cannot lock both files atomically or detect later changes.

Both trusted headers must use the same snapshot key, even for zero hits.
Compute SHA-256 over compact UTF-8 JSON of this ordered array:

    ["summary-v1", realmId, logicalProjectId, taskId, query, byteBudget, automatic, selected, dismissed]

Use false and empty arrays for omitted options. Set total to the result
count after ranking and budgeting. Set the Organis position to the highest
project task_memory seq (zero if empty). Each predecessor row contains the
event ID as id, the zero-based rank and the SHA-256 contentDigest of:

    [snapshotKey, taskIdOfHit, text, reason.matches, reason.linked, reason.verified]

For `matchAll: true` or nonempty `alternatives`, use the following ordered
array instead. Preserve the supplied order of alternatives. Omitted
`matchAll` defaults to false and `alternatives` to an empty list.

    ["summary-v2", realmId, logicalProjectId, taskId, query, byteBudget, automatic, selected, dismissed, matchAll, alternatives]

For automatic searches with a nonempty dismissal list, use v3 even when
there are no alternative terms. Pick the newest event per task, exclude
dismissed events and only then apply the 256-candidate limit. Refresh
both snapshots. Earlier versions filtered after the limit.

    ["summary-v3", realmId, logicalProjectId, taskId, query, byteBudget, automatic, selected, dismissed, matchAll, alternatives]

An automatic query with `latestFailure: true` always uses v4, even with
no results. Select the latest failed check per task before applying
dismissals and the candidate limit. Preserve superseded verification flags.

    ["summary-v4", realmId, logicalProjectId, taskId, query, byteBudget, automatic, selected, dismissed, matchAll, alternatives, true]

For guided queries in v2, v3 or v4, append `reason.alternative` (or null if absent) to the
contentDigest array. A client lacking these options cannot reuse a v1
snapshot for a guided query, even when both lists are empty.

For all versions, if `reason.unresolvedCount > 0`, append one nested array
after any alternative field, `["open-items", reason.unresolvedCount,
reason.omittedUnresolved, reason.matchedOmitted === true]`. Then append
`["superseded", reason.previousVerification]` for historical selections and
`["omitted-fields", reason.omittedFields, reason.matchedOmitted === true]`
for omitted whole fields, in that order when both apply. Unaffected results
keep their prior digest. Refresh both snapshots with readers that understand
these markers before changing the writer.

The same candidate selection and recall preview as the CLI run locally,
with at most 256 candidates. The comparison covers this specific query
and scope only. Keep snapshots including query fingerprints private.
A stale authority checkpoint requires fresh snapshots from both sources.

## Local session directory

To search the linked checkout, send a JSON object on standard input:

    printf '%s' '{"query":"review","limit":25}' | organis project sessions <registration-id> --json

Replace the registration placeholder before execution. An empty query lists
the newest sessions. The limit defaults to 100 and cannot exceed 200. Exact
session IDs rank before prefixes, then literal substrings. Ties use reverse
update time. Queries are normalized to NFC and lower case. IDs, titles,
timestamps and provider names can be sensitive. Keep JSON output private.

The CLI reads only local Codex runs with a matching host, realm, project,
registration, checkout and task binding. It searches the thread ID and
current task title. It never treats a session ID as permission to resume.
Unlinked runs and other checkouts are excluded. The directory is bounded
to 10,000 scoped identities. It does not import legacy history or inspect
raw messages. A trusted in-memory caller can also supply authorized current
summaries to searchSessions. It must check principal access and revocations
before calling and must provide one current row per provider and session.
Summary text is excluded from results. This is separate from task recall.

### Compare a frozen directory

Use readDirectoryParity(authority, scope, {legacy, organis, request})
with the search authority. Supply legacy.file and legacy.hostId. Supply
organis.file (runtime), organis.registry (registry), hostId, checkoutId
and registrationId from the trusted link. Freeze both Organis copies
together before producing headers. Independent live reads cannot prove
a common point in time. Do not add headers to operational databases.

Use the same snapshot key in all three search headers. Hash compact
JSON arrays with SHA-256 over UTF-8, using lowercase hex.

    ["directory-v1", realmId, logicalProjectId, hostId, checkoutId, registrationId, query, limit, provider]

Use the exact query, default limit 100 and null for an omitted provider.
Both Organis headers must record the runtime's maximum event sequence
(or zero) and the returned hit count. The registry must retain the same
project identity and checkout link. For each legacy result export its
zero-based rank, id as the hash of [provider,sessionId] and contentDigest
as the hash of [snapshotKey,title,updatedAt] with Unix milliseconds.
Only compare the same mapped checkout. Keep these fingerprints private.
An equal page does not establish parity for other queries or providers.

### Withdrawing a directory entry

The trusted local host may call ProjectRegistry.applySessionWithdrawals
with a registration ID and 1–1000 explicit, authenticated deletion records.
Each record contains realmId, logicalProjectId, hostId, checkoutId,
registrationId, provider, sessionId and deleted set to true. The host must
first verify the principal, provider, source authority and project mapping.
Never infer deletion from an empty result, failed request or disconnect.
There is no network or command line write endpoint for this operation.

A batch is atomic and replays are idempotent. Records persist in the local
registry across checkout changes and apply to the same realm, logical
project, provider and session ID. On the next read, directory search omits
that identity and project history no longer includes the session reference.
Execution ownership and run evidence are retained. The marker is a private
digest and must be protected with the registry. A missing registry or an
older backup requires a fresh reconciliation before serving results.

This does not erase transcripts, remove task titles, invalidate an open UI,
or synchronize other machines. Keep the legacy writer until deletion
delivery and freshness are established. Use a registry snapshot including
session_withdrawals for offline comparisons.

### Desktop local search

Select a linked checkout in Recent work. Search by title or thread ID,
or submit an empty query for the newest 20 matches. This is a read-only
local Codex directory. It does not connect to a relay or resume sessions.
The task panel retains run identifiers and status. Thread IDs appear in
the dedicated search results only.

The renderer checks the checkout and local withdrawal revision before
display and every two seconds while results are open. The page expires
after 30 seconds. Changing projects, hiding the page or losing focus
clears the query and results. Timer delays and disconnected clients can
delay clearing. The revision tracks locally applied withdrawals only.

## Reopening the writer journal

For a new synthetic scope, provision a journal and a second SQLite database
retained independently of all journal backups. Require synchronous FULL
or stronger on both connections and use separate trusted files. For
in-memory tests only, use two distinct in-memory connections.

    const first = cutover(journalDb, scope, witnessDb);
    // On restart, reopen the same logical files with the latest witness.
    const resumed = resumeCutover(restoredDb, scope, witnessDb);

The witness stores a scope and a SHA-256 fingerprint of the owner
(including its random journal ID), commands and writer history. Each
operation scans that scope. A mutation conditionally advances the witness
before committing locally. A competing copy that lost the race cannot
dispatch. If the second commit fails, both sides stop agreeing. No
dispatch grant is returned. Preserve both files, stop all writers and
reconcile against independently authenticated source receipts. Never
reset the witness using the backup or retry by creating a new journal.

The host must pin the correct independent database, restrict its writers
and prevent restoration of both files to the same old point. The local
comparison cannot detect a joint rollback or authenticate a replacement
checkpoint service. It does not guarantee recovery after a split commit.
Older journals and two-argument cutover fixtures lack independent recovery
evidence. Mobile delivery requires a previously provisioned control scope
with a witness. No automatic enrollment or migration is performed.

Run node --test tests/cutover.test.mjs tests/mobile-cutover.test.mjs to
exercise journal loss, competing copies, dropped acknowledgements, restart
and rollback.

## One project across all five features

Use the same provisioned authorities that both clients consult. Pass an object
with exactly the five keys in the table. A trusted inspection callback gets
only status and compare for one feature. It can await a native search reader
or return readParity with the preconfigured pair for that feature.

```js
import {readOfflineProjectParity} from '../packages/runtime/src/cutover-reader.mjs';
import {readParity} from '../packages/runtime/src/cutover-parity.mjs';

const report = await readOfflineProjectParity(
  {realmId, logicalProjectId}, authorities, [{file: legacyCopy}, {file: organisCopy}],
  (reader, scope) => {
    const {legacy, organis} = adapters[scope.feature];
    return readParity(reader, scope, legacy, organis);
  });
```

Include every offline SQLite input in the list, including separate registries.
The observer checks file identity and SQLite data versions across the sweep.
Keep copies immutable. These checks cannot provide a distributed transaction
or monitor omitted inputs. For non-SQLite adapters use readProjectParity from
cutover-parity.mjs without the file list and independently pin all sources.

Discard the whole result on error. A missing feature, an incomplete export
or a changed authority checkpoint requires a fresh sweep. Inspect each entry
in report.features for the current writer, counts, equality and pending
outcomes. Stop if report.blocked or !report.equal. A match is informational.
The report omits records and switch snapshots. Repeat the individual read
before any separately authorized writer change or rollback.

## Offline rehearsal

From the checkout root on Node 24.22.2 run:

```sh
node scripts/cutover-drill.mjs
```

The script accepts no arguments. It creates two synthetic client exports,
a journal, an independent checkpoint database and a worker receipt database
under a new temporary directory. Normal exit removes these files. It does
not contact a relay, open a real client profile or invoke an agent.

1. Compare five features. Switch only approval decisions to Organis.
2. Deny one request and expire another. A child process records the approved
   effect in SQLite and exits with code 73 before replying. This exit is
   deliberate. Only the parent script should exit successfully.
3. Reopen both authority files. Confirm that matching client views alone
   cannot clear the uncertain attempt. Reject replay and rollback.
4. Match the stored receipt to the outstanding attempt, command and input.
   Record the outcome once. Drop one decision from one client and verify
   that rollback still fails. Restore it and compare again.
5. Return approval decisions to the legacy writer. Replay all three requests
   and verify their original outcomes without another dispatch.

Expect one JSON line with features=5, decisions=3, lostReplyBlocked=true,
missingRowDetected=true, effects=1, unresolved=0 and writer=legacy.
On failure discard the rehearsal result. In a real incident keep the journal
and independent checkpoint intact. Stop affected dispatch, verify the original
attempt at its source and reconcile only with authenticated evidence. If the
receipt is unavailable, keep the attempt unresolved. Never infer failure
from a disconnected client. Re-read both snapshots before separately approving
a rollback. This drill simulates the clients and trusts the local test receipt.
It does not verify live client compatibility or independent failure domains.

### Switching control or handoff on frozen copies

Stop both writers and keep both database files and their directories fixed
until the switch finishes. Compare the legacy export with the native Store
using readParity. Review the Organis snapshot digest, project, feature,
hosts and direction independently. Pass the reviewed digest, legacy and
organis file/hostId pairs, and target to switchOfflineRecords alongside
the authority, scope and a synchronous approval callback. Only an explicit
true after reviewing the frozen decision authorizes the second read.
The adapter rechecks both sources before changing the journal. It cannot
lock separate hosts or replace the host's write freeze.

For rollback, refresh both checkpoints at the current epoch and revision,
compare again, and approve the reverse direction with the new digest.
On any error keep dispatch stopped and verify journal ownership and
unresolved attempts before retrying.

### Approval history and replay protection

For the approval feature use switchOfflineRecords with the same freeze
and review process. Supply the dedicated Organis claimTarget (project,
target, controller, generation and full request list) used for comparison.
Review controller and generation with the direction and digest. The
callback never receives the request arguments.

The low-level approval change(target, snapshots, rows) now requires the
complete normalized approval rows even for an empty ledger (pass []).
The authority recomputes their digest, checks every existing command and
reserves missing IDs atomically with ownership. Each new ID advances the
revision once. Refresh both exports using the returned epoch and revision.
Do not reuse the previous checkpoints. A historical approval prevents
redispatch without claiming a successful effect. A conflicting result,
omitted command, unresolved attempt or unrepresentable outcome stops the
switch. Preserve the ledger and resolve the discrepancy at the source.

### Reviewing both search views before a writer switch

Freeze the two clients and prepare summary and directory inputs at the
same project, host pair, epoch and revision. Use separate frozen exports
for each query. The directory also needs its registry, for five distinct
SQLite files in total. The host must ensure both runtime copies came from
the same freeze. An equal journal position cannot prove that on its own.

Call `await reviewOfflineSearch(authority, scope, {summary, directory})`.
Each input has the same shape used by its individual parity reader.
Review the two query configurations locally along with the counts, hosts,
writer, epoch, revision and combined digest. The digest includes both
request keys, even for empty results. This covers the selected queries
only. Keep their contents and digests local.

Pass both inputs, the reviewed digest and target together as the third
argument to `await switchOfflineSearch(authority, scope, inputs, approve)`.
The synchronous callback must return true for the reviewed direction.
Both views are read again and all five sources monitored through approval.
Keep the freeze until the promise settles. If it fails, verify the journal
before resuming. For rollback refresh all five checkpoints and repeat the
review with a new digest and reverse direction.
