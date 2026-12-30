# Local worker assignment

Use a single trusted SQLite authority per realm. The controller provides
independently observed resource snapshots, a model quota and the current
permission policy. Keep the database and launch callback inside that
controller. Workers must never supply their own authorization or stop proof.

1. Call `budget.assign(job, devices, quota)` for a ready task. Manual selection
   takes exactly one device. With explicit automatic mode, supply up to 64
   distinct candidates in preference order. The allocator tests each eligible
   candidate under the same write lock and reserves the first fit. Inspect
   `considered` for each rejection. A null lease means wait. Changing models
   or accounts requires a separate decision. A lease grants no launch rights.
2. Obtain an approved claim for the same task and device through `localClaims`
   on the same connection. Release an unused hold if the claim fails. Supply
   the exact attempt and current measurements to
   `budget.start(lease, job, device, quota, attempt)`. Stop if it returns false.
   The hold records the local controller and its enrollment generation.
   A hold made before enrollment is valid only for the first generation.
   After controller replacement (even under the same name), release unused
   holds and assign again. Old holds without enrollment records cannot start.
   For a running process, keep capacity reserved until exit is verified.
3. For local AI use the [summary launch](local-summary.md#assigned-reviews).
   For other tools use `budget.launchAssigned(lease, claims, request, attempt, spawn)` once.
   The controller checks permission and exclusive devices again after preparation,
   including checkpoint restoration. Supply repeatable synchronous policy and
   inventory readers. A later observation cannot extend the original deadline.
   If the final check fails, cancel the claim and confirm that no process is
   running before settling the reservation as described in step 4.
   The synchronous callback must launch only the approved request. The earlier
   committed reservation survives an exception, including a lost process handle.
   Reconcile with the supervisor before retrying. The lower-level `reserve`
   API only accounts for capacity and cannot be used with this launch method.
4. During execution the trusted host can report
   `budget.observeTree(lease, {device, attempt, at, parentMiB, childrenMiB})`.
   Use the original device ID, claim attempt and local sample timestamp in
   milliseconds. Omit the attempt only for lower-level unassigned reservations.
   Aggregate all descendants at the same observation as the parent. Do not
   sum independent lifetime maxima or count threads as separate processes.
   Keep a trusted process supervisor responsible for attribution and sampling.
   Self-reported usage from an untrusted worker cannot establish a bound.

   Samples above the reservation increase the device charge immediately and
   log `ram-overrun`. This can block a peer even after activation. It does
   not stop the running process or guarantee that unsampled spikes are caught.
   A late sample may raise the peak until stop confirmation. Older activations
   without a memory window must settle before a fresh launch.
5. Wait for verified process tree termination. Record it with
   `claims.stopped(request, attempt)` before `budget.release(lease, receipt)`.
   The receipt carries the same attempt, confirmed stop, simultaneous parent
   and child peak memory, actual quota units, cost in micros and reset time.
   Expiry or cancellation alone cannot return active capacity. Retry settlement
   after an interruption with the same receipt. An already settled lease returns
   false and adds no second sample or debit. The largest observed tree
   total or receipt total, whichever is higher, contributes one history entry.
   Reopening the ledger or expiring a lease preserves the observed peak.

### Settle a job with missing telemetry

Always verify exit and provide actual units, cost and reset time. For an
assigned job include the original claim attempt. Choose one memory source:

- Supply simultaneous parentMiB and childrenMiB from the trusted supervisor.
- Set `memory: 'observed'` to use the peak persisted by the controller
  when coverage was adequate. A lease without a sample rejects this option.
- Set `memory: 'unavailable'` if monitoring failed or coverage was inadequate.
  Omit both numeric fields. The ledger releases capacity and charges usage
  once, but records a gap instead of a zero or an estimated peak.

A gap in the last 20 outcomes makes the profile uncertain. Other profiles
can use the returned slot subject to the same device and quota limits.
When a trusted measurement arrives, call
`budget.recoverPeak(lease, {attempt, parentMiB, childrenMiB})` once.
For a lower-level reservation without a claim omit attempt. Corrections
keep the original settlement order and cannot lower a partial peak.
They do not reopen the lease or charge again. Without a correction, 20
new verified measurements for that profile restore confidence. Use only
independent observations for calibration. Never repeat a sample to meet
the threshold. P95 uses measured values in the latest 100 outcomes.

The execution host records its clock per command. A request already expired
on arrival cannot be approved later. A backwards observation before reservation
expires the pending grant, as does a missing clock record on a legacy pending
or approved command. Submit a new command ID for fresh review. After reservation,
a failed launch check consumes the one-shot launch right but retains ownership
until the supervisor verifies termination or confirms the attempt never started.
The ledger stores the host monotonic tick and remaining milliseconds alongside
wall time. Each transition takes the shorter of the absolute deadline and the
remaining interval after elapsed time. A frozen wall clock cannot extend an
observed interval while the host tick advances. Use one host per ledger.
A backwards tick or missing observation invalidates a pending grant.
Two stalled clocks cannot establish elapsed time.

On supervisor startup, open claimControl before admitting work. It compares
a target-specific digest of the local boot session with the saved marker.
A missing or changed marker on an enrolled target advances its generation
once, revokes pending and approved commands and leaves admission disabled.
This includes the first upgrade from a ledger without boot markers. Reconcile
old attempts with the original generation and exact exit verifier, then call
recover with the new generation and independent ownership evidence. Do not
erase reservations or assume a reboot is evidence of process termination.

The process caches a digest of the macOS boot session UUID, Linux kernel boot
ID or Windows CIM LastBootUpTime. An unavailable source prevents new work.
Windows requires system PowerShell and the local CIM module under the standard
Windows installation directory. A timestamp is not a unique boot identity.
Cloned or restored machines and clock source changes require explicit controller
replacement if boot continuity is uncertain. The marker is not authentication.

For a user stop, pause admission with `options.stopped` and separately ask
the owning supervisor to cancel each live attempt. Persist the cancelled
task in the controller's plan before settlement. Resuming admission alone
must not requeue it, even with retries enabled. A pending task left in
the plan can become eligible again once its reservation is settled.

For a narrower stop, persist `options.stoppedRoots` as an array of distinct
task IDs on the trusted controller. Recompute from a complete snapshot with
live attempts marked running. A stop follows local parent links and visible
GitHub subissues through all levels. It does not follow derivations or
prerequisites. Unknown roots and cycles within parent links invalidate the
plan before scheduling or selecting stop targets. Multiple local parents
can share a child. A parent may wait for its child because prerequisites
are checked separately. The controller checks
the plan again after launch preparation. A running task keeps its slot and
file scope until its process tree exits and the reservation settles.

For supervised jobs, create one `plannedRuns` registry per trusted plan and
controller generation. Supply the same synchronous reader as the budget.
After activation, use the registry to launch each supervised attempt.
Persist stop selections before applying them.

```js
import {plannedRuns} from './packages/runtime/src/planned-run.mjs';

const runs = plannedRuns({budget, readPlan});
const handle = runs.launch({claims, request, lease, attempt}, supervisor.launch);
// After the trusted controller updates the plan:
const signalledAttempts = runs.applyStops();
```

The returned IDs identify newly signalled attempts only. They do not prove
that a process stopped. The registry uses the current hierarchy and its own
live handles even if the saved task already says cancelled. Observe each
selected handle's `stopStatus`. On `retry-stop`, retry via that same handle's
`retryStop()` and reconcile failures with the supervisor. Reapplying the
selection does not send duplicate signals. An `exit-unknown` result retains
the cancellation route and requires independent exit verification.

If the plan is unavailable or incomplete, reconcile the selection before
retrying. A trusted operator can still call `runs.stopAll()` to signal every
tracked attempt without reading a plan. This does not prevent new admissions.
Keep the original selected IDs until every affected attempt is accounted
for. A registry cannot signal another process's jobs, recover lost launch
handles or survive a controller restart. Check the durable claims and
supervisor records before restarting work. Never release a reservation
based on a signal, plan state or missing handle alone.

### Retry a committed cancellation after restart

If the original supervisor is still tracking its process trees, reopen the
same local claim database and check the controller generation and boot
session. Bind its trusted synchronous `requestStop(command, attempt, hash)`
dispatcher when constructing `localClaims`. Call `claims.retryStops()` on
reconciliation. It retries only durable `cancelling` rows for that target,
controller and generation. An uncommitted request needs a fresh decision.
A replacement generation must follow the ownership recovery procedure.

The dispatcher must match all three fields to its original process record,
be safe to call repeatedly and enqueue cancellation without waiting for
exit or reentering the database. A missing record must return false. Each
result contains the attempt ID and a boolean `requested`. False includes
lost replies. A true result still requires a verified process tree exit
before settlement. A fresh supervisor without the original tracking data
cannot reconstruct ownership from this ledger or a stored PID.

Use one trusted clock and publish increasing timestamps for changed readings.
All controllers sharing the ledger must upgrade together. Drain outstanding
work first. Historical denials have no recoverable observation timestamps.
The ledger retains the latest evaluated device time and
account/model quota time independently, including on capacity denials.
An older reading produces `stale` even inside the freshness interval.
For local readings, preserve the immutable `sampleTimes` for memory, non-CI
load and CI plus the committed CI vector `ciUsed` across transport. Once recorded, aggregate-only readings for that
device are rejected. The oldest time still bounds expiry. A new memory reading
cannot override a newer CI observation, or vice versa. Identical readings can be replayed.
If two readings for a source disagree at the same timestamp, the ledger
rejects both as `stale` until a newer reading arrives for that source.
The comparison uses integer budget units, including configured ceilings,
safety margins and pause status for the local memory sample. If a newer reading arrives
between activation and launch, reconcile the claim and confirm no process
is running before settlement. Never release an active lease on that error alone.

Run `node --test tests/worker-*.test.mjs` with Node 24. The lifecycle test
uses a local worker thread, synthetic grants and a private database. Remote
supervisors, provider billing feeds and actual CI inventories are separate
integration points.

## Fail over a checkpoint

Use the same protected authority and a trusted supervisor at both ends.
Pass the active source lease as `sourceLease` to `handlePressure` so a critical
checkpoint records its source assignment. Obtain the target ticket and call
`store.prepareAssigned(ticket, target, { transfer, signal })` with a bounded
encrypted transport. The adapter must verify the intended destination.
The transfer wait ends at the earlier of the configured timeout and the
remaining checkpoint lifetime. The transport must honor the abort signal.
A late reply cannot report readiness after another controller has pinned a
successor. Readiness is provisional until launch checks ownership again.
The staged handle keeps ciphertext and exposes no state for direct reading.

Only after successful preparation, confirm termination of the source process
tree and settle its exact lease. Reserve the same task on the target. The new
approved claim must name the ticket as its artifact. Activate the target
reservation with its own claim attempt. Call
`stage.launch({ budget, claims, request, lease, destinationAttempt }, spawn)`.
The synchronous callback receives the approved request, its attempt and the
restored state. Treat notes, patch text and tool results as inert data.
Never replay completed tool calls from this callback.

Once a successor is pinned, a lost launch reply or a crash requires supervisor
reconciliation. There is no automatic second launch. Preserve the original
encrypted backup. Do not clear database rows to recover capacity. This local
integration assumes an authenticated transport and independent exit evidence.
It cannot stop a remote process or grant remote permissions.

### Transport between trusted supervisors

The optional `checkpoint-transport.mjs` adapter uses a separate TLS 1.3
connection per checkpoint. It does not start a listener on import. The host
supplies `credentials` with a private CA, certificate and key on each end.

- Construct `checkpointServer({credentials, authorize, stage})` on the
  receiver. Bind it explicitly to the approved interface. The synchronous
  policy must match the client certificate fingerprint and ticket against
  a current, unexpired grant for this receiver before and after staging.
  Implement `stage(scope, bytes, signal)` as an idempotent encrypted write
  and readback. Honor cancellation and enforce local expiry and capacity.
- Pass `checkpointClient({credentials, host, port, target, serverFingerprint,
  authorize})` as the transfer callback. The client checks the store's
  target and the peer certificate. Both fingerprint values are lowercase
  SHA-256 hex over the leaf certificate. Bind client authorization to the
  current ticket, target and fingerprint. The store checks restored data
  against its original authenticated checkpoint metadata.
- The wire carries only an opaque ticket and ciphertext (up to 1,048,604
  bytes). A readback confirms the round trip. Durability depends on the
  staging backend. Never treat a timeout as proof that no copy exists.

Run `node --test tests/worker-recovery.test.mjs` with Node 24 and OpenSSL.
The peer fixture tests both volatile and persistent copies in separate
loopback processes.

### Retain an encrypted replica across receiver restarts

1. Obtain `store.replicaPin(ticket, target)` while the source is intact.
   Retain the ticket, target, original expiry and ciphertext digest via the
   trusted control plane. Bind them to the authenticated sender fingerprint
   and the receiving authority. Do not accept these pins from data packets.
2. On the receiver, open a dedicated, access-controlled SQLite file with
   durable journaling and synchronous FULL. Construct
   `checkpointReplica(db, {target, maxBytes, grant})`. For each operation
   the synchronous grant callback must independently allow the action
   (`stage` or `read`) and return the original pin plus `fingerprint`, or
   return null. Check current revocations and ticket expiry on every call.
3. Pass all three callbacks with
   `checkpointServer({credentials, authorize, ...replica})`.
   Stage once using the normal client. For recovery use a client with
   `action: 'read'` as the transfer callback. It transmits the ticket with
   a zero body length. Keep the original authority, decryption key and
   exit evidence available. The replica cannot reconstruct lost permissions.
4. With the synchronous `sweep` callback the server checks for expired
   rows on listening and every 30 seconds while open. Set `intervalMs`
   between 1,000 and 300,000 to adjust the interval. Monitor the server's
   `replicaSweepFailed` event for maintenance failures. The next tick
   retries. Wait for the server's close event before closing SQLite.
   Expired rows remain inaccessible between sweeps and are also removed
   on access. The receiver persists both the wall-clock watermark and
   elapsed host time. A stalled wall clock cannot extend a replica's
   lifetime while the host timer advances. A backwards host tick blocks
   this receiver until the wall clock reaches the latest stored deadline,
   even if a subsequent process sees the old tick again. Upgraded stores start measuring elapsed time on first
   access or sweep. No timer detects a restored database image or time
   lost while both clocks were stopped. Use trusted clocks and current grants. The capacity limit counts ciphertext
   bytes, excluding SQLite overhead. Deletion is logical, not secure erasure.

For assigned checkpoints, the source must still own its lease before
capture and again when saving. Before pinning a successor, the controller
checks the destination claim, enrollment and boot session under the same
write lock. If they changed, the ticket stays unpinned. Reconcile the stale
attempt and its reservation before assigning another one. Once pinned,
an uncertain launch still requires explicit reconciliation.

The authority records wall time, host monotonic time and the remaining
lifetime at save. Each observation takes the shorter of the wall deadline
and the previous budget minus elapsed time. Transfer timeouts use that same
budget. Observed expiry during exit verification survives a rejected pin.
Keep controllers on the same trusted clock domain. A backwards host tick
retires the ticket. Two stalled clocks or a reboot with a higher tick cannot
be reliably detected by this check.

Finish pending handoffs before upgrading all controllers together. Do not
mix controller versions. Tickets without elapsed time evidence, including
older backups, cannot resume automatically. Keep the original encrypted
bytes for reconciliation. Verify the previous attempt has stopped and
obtain a new authorized attempt before replacing an expired checkpoint.

### Reopen the controller

Reopen the same authority with its original project scope and key. Call
`store.pendingAssigned(task, target)` from a trusted supervisor with
`inspect` permission. The returned metadata contains the ticket, original
attempt and lease. Never expose these identifiers through public alerts.

- `verify-source` means source settlement is incomplete. Prepare the replica
  and verify the original process tree before returning resources.
- `source-settled` means the ledger records settlement. The launch gate still
  requires independent stop evidence, an approved target and a fresh lease.
- `verify-successor` means a launch was pinned without a confirmed restore.
  Reconcile that attempt. Never create another successor from the same ticket.

A null result means no pending transfer for that task and target. It does
not prove a worker exited. After a committed restore consult the worker
ledger for the active destination. Expired or unauthorized checkpoints
cannot be recovered through this lookup.

If an assigned checkpoint expires before a successor is pinned, keep the
ticket from the supervisor's saved receipt. After verifying source exit,
settling the source and reconciling all reservations for the task, call
`store.retireAssigned(ticket, target)` with explicit `retire` permission.
This records expiry without deleting ciphertext, returning resources or
authorizing another run. An older ticket without a monotonic deadline must
reach its wall deadline first. An ambiguous pinned attempt requires separate
reconciliation. A plain save cannot retire an assigned checkpoint. Request
a new approved attempt with fresh input, never the retired ticket.

Run `node --test tests/worker-recovery.test.mjs` to exercise a process
exit after checkpoint commit. The test controller owns only an in-process
Worker. Its parent observes process termination and passes the same
disposable key to a new controller via stdin. This evidence does not cover
detached descendants or a remote host.

## Enforce a work plan

Configure a dedicated controller database with a synchronous `readPlan`
callback on `workerBudget`. Once configured, the database requires a plan
even after reopening. Do not mix standalone capacity reservations into it.
For local plans, the callback returns a complete, independently refreshed project snapshot,
a Map of trusted task specs, planner options and `current: true`. A revoked
or incomplete snapshot must set `current: false`. Do network reads before
entering the lock. Task titles and issue bodies cannot define scopes.

Each spec supplies its stage, state, attempts, read and write paths, tool
(`codex`, `claude` or `local-ai`), account, model and approved artifact ID.
Keep the selected task pending until the launch callback. The ledger counts
other held, active and orphaned assignments as running even when the plan
reader has stale execution state. A missing or changed scope needs reconciliation.

Use stable, unique task IDs within this database. The approved scope digest
includes the prior attempt count. Keep that count unchanged until launch.
It also binds the selected task's full chain of visible parent links and
its transitive prerequisites, traversed separately. Moving a parent or
removing a completed prerequisite requires a fresh review. Reordering
links or changing provenance alone does not. The digest covers only the
relationships returned by the selected snapshot. Request hierarchy data
when reviewing GitHub subissues. Before upgrading, settle live work and
release unused holds. Earlier approval digests cannot authorize new starts.
A held lease released before activation does not consume a try. Once activated,
settlement consumes the try even if the launch response was lost. A stale
pending or retryable task returns `plan-replayed` without using a planning
slot. Its dependants wait. Advance the count only after reconciling the
outcome and obtain approval for the new digest within the retry limit.
A checkpoint successor also requires a remaining try, a new count and the
approved ticket. Changing the artifact alone cannot restart a task.
Old settled plan records without attempt counts require manual reconciliation
under a new task ID. Do not delete history to unlock them.

When GitHub reports an open issue as `REOPENED`, a cached local success
cannot establish which revision completed. The planner shows it as
`unassigned` and waits for a new assignment or an explicit GitHub completion.
It neither deletes the old result nor retries the task automatically.

A local completion remains recorded when a prerequisite is added later.
Until that prerequisite succeeds, the planner prevents dependent work from
starting, including work already reserved. Parent and derivation links do
not imply prerequisites. A launch check cannot terminate a running process.

The policy callback checks the exact device, account, model and immutable
grant against the user's decisions. Require a matching independently approved
scope digest in the policy result. Never echo a proposed digest as approval.
The approved claim must reference the same artifact. The general launch callback
receives the grant as its third argument. Enforce it in the tool adapter and
resolve filesystem aliases before planning. For conflict checks only, the
planner decomposes logical paths, converts them to lowercase then uppercase
and recomposes them. A writer holding `src/Straße` blocks both reads and
writes under `SRC/STRAẞE`. Two readers can still share a path. The grant
retains its original spelling. This conservative comparison can serialize
distinct files on case-sensitive volumes. It cannot resolve symlinks, hard
links or short names. Local AI is restricted to plan
and review stages without writes. This API supplies no filesystem sandbox
or AI transport. Use only approved input data with an isolated adapter.

## Exercise cancellation with local processes

The budget test also runs the bundled two-process fixture. Use one
`fixtureSupervisor()` per attempt. Pass its verifier to `localClaims` and
its synchronous launch callback to `budget.launchAssigned`. The only
accepted artifact is `fixture-tree` with an empty argument list. The
handle records cancellation before sending the stop over the owned IPC
channel. A close event alone is insufficient. The fixed parent must
report a matching descendant exit, the direct child must exit and close,
and the descendant PID must no longer be live. Never signal stored PIDs.

The proof stays in the original supervisor. A new instance cannot infer
termination from a database record. Keep the claim and reservation if
evidence is lost. This protocol relies on the trusted fixture's fixed
process topology. Do not use it to supervise arbitrary worker binaries.

## Exclusive devices and interactive sessions

For a shared device pool, configure the trusted controller with
`readExclusive({task,device})`. Return a synchronous snapshot
`{at,until,resources:[{id,kind,available}]}` in milliseconds, valid for at most
30 seconds. Supply the complete set of up to 64 required resources, using the
same opaque lowercase UUID across every alias. Kinds are `device` and `gui`.
Use an empty array for jobs requiring no exclusive resource. Missing inventory
blocks admission. Report external use as unavailable. This local database
cannot lock an independent CI service or another controller.

Drain legacy reservations before enabling this mode. Enrollment persists
across restarts and requires the assignment API on every connection. The
allocator binds the set to the lease, checks it at activation and again
immediately before synchronous launch. A denied launch consumes that attempt.
Keep its reservation until verified stop and settlement, even after expiry.

## Compare models before assigning a worker

Call `budget.reviewModels(job, device, quota, alternatives)` before requesting
a lease. Supply the primary model's quota and up to 16 distinct alternatives
as `{quota, units, micros}`. Each quota names a model on the same account.
The task, host, resource requirements and selection mode stay fixed. Use
separate requests if a model needs a different resource profile.

Show the returned `models` in input order, primary first. An `available`
row reports the estimated charge, remaining units and funds after the task,
and an expiry time. Near a limit or over budget, show `resetAt` and offer
to wait. Only suggest another model if its row is still available. A pinned
plan can block the change even when that model has capacity.

After comparing candidates the controller checks each available model again
against the plan, authorization, account usage requirements and exclusive
device list. These readers must be repeatable and must not prompt the user.
A withdrawn or changed approval invalidates the suggestion. A shorter device
deadline shortens its lifetime. A longer one never extends the original quote.
Refresh stale rows before choosing. A review neither holds a slot nor
guarantees that the next assignment or launch will succeed.

Pipe one trusted controller result from `JSON.stringify(budget.reviewModels(...))`
to `organis project compare-models` (64 KiB maximum). Use `--json` for
a reduced report. The CLI prints UTC deadlines, estimated cost in millionths
of the configured currency and near-limit account windows. An unknown
account reset stays unknown. For available quotes the CLI shows estimated
job usage (`units`), the model units left after the job (`remaining`) and
the remaining budget in millionths (`funds`). A zero balance is valid.
When at most 10% would remain, `nearLimits` identifies usage, paid cost,
or both. For a rejected quote, `shortfall` shows how many additional
units and millionths would be needed under the current limits. Zero means
that limit alone would allow the task. If either deficit exceeds safe
integer precision the review omits both amounts and retains the rejection.
Expired rows omit these figures. An expired account block still suppresses
alternatives until a fresh review, even if another quote has a later expiry.
A missing or future review timestamp, a deadline
more than 30 seconds after review, or an elapsed quote invalidates that
suggestion. An account block suppresses alternatives. No account, device or
task identifier is printed. The CLI does not authenticate its input, contact
providers, approve a purchase, or switch models. Use the controller's clock
domain and refresh before acting.

Review records observations and decision reasons in the shared authority.
It never reserves a slot, starts work or selects a replacement. Wait for
an explicit choice and call `assign` with fresh readings and the chosen
model's own usage and price. A preview cannot authorize a later launch.

## Bind a model rate to a reservation

For a model billed at a fixed rate per usage unit, the trusted controller
can call `budget.recordRate({account, model, at, expires, microsPerMillion})`.
Use epoch milliseconds for both timestamps, and the same currency and usage
unit as the quota. The rate is an integer in millionths of the currency per
million units. For example, 10 units at 100001 micros per million cost 2
micros after rounding up. Do not derive a rate from account percentages or
use a single rate for mixed input and output prices.

Omit `micros` from the job or alternative when reviewing a registered rate.
To reserve the exact choice, pass the reviewed model, unit counts, `micros` and
`rateAt` on the job to `assign`. If the rate changed, review it again.
A rate update after reservation also requires a fresh reservation, even if
the rounded cost stays the same. The lease cannot outlive its rate.

Existing fixed-price jobs can still supply an explicit total until the
controller registers a rate for that account and model. After registration,
a missing or expired rate, conflicting observations at the same timestamp,
or an inconsistent total blocks admission. Publish a newer reading to
resolve a conflict. A rate does not grant permission to spend.

For separate input and output rates, replace `microsPerMillion` with both
`inputMicrosPerMillion` and `outputMicrosPerMillion`. Each job or alternative
must supply its own `inputUnits` within the total `units`. The remaining
units are the output allowance. Use this only when the quota counts the same
units. Combine both charges before rounding once. The reservation binds
the split even if a different split would round to the same total.

## Bound remote cache transfers

A spill of replaceable data shares one `timeoutMs` budget across writes
and verification reads. Local bytes stay available until every requested
replica verifies and the final permission check passes, unless the item
itself expires. A separate read divides its remaining time between the
remaining replicas. A fast failure leaves the unused time for later copies.

The cache checks both the absolute expiry and elapsed lifetime from local
insertion. A backward clock reading blocks access. Transport adapters must
still enforce absolute expiry and honor cancellation. A local timeout cannot
prove that a remote write stopped. Never wait for a spill before saving a
critical checkpoint.

## Publish pressure independently of job requests

Create one `workerPressureSampler({id, budget})` per monitored host in the
trusted controller. Poll with the supervisor's current tree reading and
pressure limits even when no jobs are queued. Pass the returned sample to
`observeUnderPressure` for that same host. The poll records pressure in
the reservation database without waiting for CPU or CI inventory. A failed
poll pauses admission. Do not schedule if publishing the reading fails.

Pressure is ordered by poll start, separately from memory, CPU and CI.
Its oldest input still bounds the lease lifetime. Once a host has reported
pressure, a capacity snapshot alone cannot resume scheduling. Supply a fresh
healthy reading after a warning, missing observation or conflicting reports.
An update between activation and launch invalidates that activation. Follow
the normal cancellation and verified exit procedure before releasing its slot.
A warning alone does not terminate a running process.

## Monitor an assigned worker until shutdown

Use `monitorWorkerPressure` **instead of** a separate polling loop on the
same host. The caller owns the abort signal, the local budget and the
checkpoint volume. Supply a synchronous `tree()` reading, an interval of
at least one second below both 30 seconds and the sample age limit, and
a synchronous `report(event)` callback. Provide enough time for two reads
within the age limit. Start and stop both pause admission. A rejected
monitor promise requires the controller to suspend dispatch.

On warning the monitor starts at most one optional cache spill. On critical
pressure it calls `assignments()` for the host's supervised jobs. Return
entries with `store`, `sourceLease`, `task` (the assigned checkpoint
descriptor) and a synchronous `capture()` of the four checkpoint fields.
The store checks permission and the source assignment before capture and
again before committing. A critical reading can trigger a save before the
swap trend is known. Insufficient disk space prevents collection.

Reports contain a sample, per-entry tickets or failure reasons, pending
spill status and any disk block. Repeated critical polls reuse the pending
ticket. A ticket alone cannot start a successor or stop the source. Follow
the verified handoff procedure above. The monitor never changes OS swap
settings, installs a service or terminates a process.

## Enforce shared account windows across models

Set `requireAccountUsage: true` in the controller's authorization policy for
accounts that require a fresh provider check. Before comparing or assigning,
call `await budget.refreshCodexUsage(account, checker)`. Supply a trusted
checker bound to that account's verified local profile. It receives
`{includeUsage:true}`. Keep profile binding outside renderer and worker
control. Never infer the binding from a usage percentage or display name.
The desktop usage display does not enroll an account in the scheduler.

A successful response may itself report an exhausted account. The returned
`current` means this observation won the ordering check. `available` indicates
fresh evidence, not permission. Always let the scheduler evaluate the job.
On a database or clock error suspend dispatch. A failed provider poll records
a block. A delayed older result cannot clear a newer restriction. Poll times
are ordered by request start in epoch milliseconds. Conflicting readings in
the same millisecond require a later check.

For another trusted source, `budget.recordAccountUsage(account, snapshot)`
accepts the normalized usage object with `observedAt`, `blocked` and up to
two windows. Each window has a unique `primary` or `secondary` name, numeric
`usedPercent` and a future `resetAt` in milliseconds or null. A missing
reading can be reported as blocked with an empty window list. Only the
account key, time, block flag and reduced window fields are persisted.

Once recorded, the observation applies to all models of that account until
refreshed, even if a caller omits the policy flag. A block or 100% usage
stops dispatch. At 90% or above, show `accountWindows` and `accountOptions`
alongside any separate model quota warning. Unknown reset times stay null.
The first known window reset or 30 seconds from poll start ends validity,
whichever comes first. Refresh before retrying. A reset alone grants no
capacity. Activation and launch check the account again. An active reservation
that cannot launch still needs the usual confirmed stop and settlement.

## Use GitHub issues as planned worker tasks

    organis project github example 12 example/demo --read-github --worker-ids --json

Use the complete projection as the plan snapshot. Key the trusted local
specs, budget request and execution claim by the same returned task ID.
Use the repository and issue number to confirm the selection with the
operator. Issue text is neither required nor requested in this mode.
An ID is `gh-` followed by the lowercase SHA-256 hex digest of the UTF-8
default task ID, including its `github.com:issue:` prefix. This is a stable
identifier, not a secret. Reserve that namespace for GitHub tasks. Do not
schedule a second local alias for an existing assignment.

The scope digest binds the project, issue ID, case-insensitive repository
and issue number in addition to the local grant. A transfer or renumbering
requires a new review. Never move an old grant to the new location.
Create a dedicated source on the same SQLite connection as the budget.
Pass its original reader directly. A copied snapshot or a wrapper returning
`current: true` cannot authorize GitHub tasks.

```js
// Import githubWorkerController from apps/cli/src/github-project.mjs.
const source = githubWorkerController(db,
  ['example', '12', 'example/demo', '--read-github'], {projectId, readLocal});
const budget = workerBudget(db, {authorize, readPlan: source.readPlan});
if (!await source.refresh()) throw new Error('Refresh failed');
```

The trusted controller supplies synchronous `readLocal()` returning
`{specs, options}` and an independently approved project node ID. Run
`refresh()` outside the lock on a dedicated controller. The controller runs
read-only `gh` queries asynchronously with titles excluded and checks the
result twice. It does not accept saved JSON. Call `source.invalidate()` on
access loss. Invalidation or another refresh on the same controller cancels
the pending query. The plan age limit also bounds the refresh. A different
controller sharing the database can invalidate the revision immediately.
Its peer checks the revision between queries and discards late replies.
No automatic polling occurs.

The database pins one project and a digest of the case-insensitive set of
repositories. Use a separate database for a different selection. A second
controller cannot expand the set or silently drop a repository. Issue data stays in
memory. Starting a refresh invalidates older results across controllers,
even if the new request fails. Only the latest request can supply a plan.
Refresh before the 30-second limit measured from request start. Either
clock expiring or moving backwards blocks use. Refreshing cannot extend
an existing lease. Recheck before launch and reconcile running work
separately when access changes.

Add `--hierarchy` to see the immediate GitHub parent and in-scope children
in the plan. For a local task graph, `parentTaskIds` lists grouping links
and `derivedFrom` lists provenance. Neither relation transfers permissions,
sets priority or establishes a prerequisite. Use explicit predecessor links
for execution order. Inspect each row's stage, state and optional blocking
task (`by`) to locate a stalled step. A missing external parent is not
evidence that the account can view the whole hierarchy.

### Observe the fixed local process pair

After assigning the lease and before creating the claim verifier, construct
one supervisor for that lease. Use the same clock as the budget.

```js
const supervisor = fixtureSupervisor({memory: {budget, lease, now, intervalMs: 1000}});
const claims = localClaims(db, {...claimOptions, verifyExit: supervisor.verifyExit});
// Submit, approve, claim and activate using the sequence above.
const handle = budget.launchAssigned(lease, claims, request, attempt, supervisor.launch);
const initial = await handle.memory.first;
const latest = handle.memory.status();
```

The first promise resolves on the first observation attempt or monitor stop.
The view reports samples, missed readings, peakMiB and stopped. A missing
peak is null. A stopped monitor does not prove worker exit. Cancellation
stops sampling and aborts the current OS read. Follow the independent
termination and settlement checks even when all observations fail.

This opt-in observer covers the fixed fixture with one direct child and
one grandchild. It checks both parent links on each poll. It cannot measure
a general provider tree. macOS and Linux use resident KiB from /bin/ps.
Windows uses working set bytes from local CIM under the standard Windows
installation. Shared pages may count twice and brief spikes may be missed.
Sampling is serial, with 250 to 60000 ms between completed polls. Only
the aggregate peak is persisted for the lease. Do not infer free memory
from a failed observation or use process identifiers as exit receipts.

### Monitor a variable local Codex tree

A trusted controller can attach to an existing local Codex run after
activating the matching assigned lease. Keep the original runtime instance.
The runtime task and command IDs must match the execution claim. Use the
claim attempt, not the separate runtime attempt ID.

```js
const watcher = budget.watchRun(lease, attempt, runtime, run.id, 1000);
const {samples, missed, latest, stopped} = watcher.status();
// When leaving the controller:
watcher.stop();
```

For an existing scheduler use `await budget.sampleRun(lease, attempt, runtime, run.id)`
instead. Neither API starts work or establishes termination. A second
runtime opening the same database cannot sample a saved PID. The controller
must independently authorize the run and verify exit before settlement.

The monitor includes the wrapper, provider and descendants still attached
to the wrapper. Missing or changing membership, unavailable tools and
incomplete readings are missed samples. No zero is substituted. Reads
are limited to 128 processes, 16 levels and five seconds. macOS and Linux
need /usr/bin/pgrep and /bin/ps. Windows uses local CIM. A poll is not an
atomic OS snapshot. Shared pages can be counted twice, and transient or
detached descendants can be missed. This measurement is unsuitable for
detecting escaped processes or deciding that a workspace is free.
