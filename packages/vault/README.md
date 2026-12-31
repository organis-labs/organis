# Local project vault

This private workspace is an offline library. No collector, cloud, device
enrollment or automatic startup is enabled. Run `node --test tests/vault.test.mjs`
at the workspace root after npm ci.

- Construct one vault per project with `await createVault(policy)`. Supply
  realmId, logicalProjectId, positive epoch, an Ed25519 writer public key,
  one to 32 device public keys and a separate recovery public key. Use
  WebCrypto RSA-OAEP SHA-256 encryption keys (2048 bits or more).
- Pass a trusted reference {epoch, recordId, kind} to vault.seal(ref, bytes,
  signingKey) or vault.open(ref, envelope, privateKey). Use a unique immutable
  recordId for each version and kind record or attachment. The size limit is
  8 MiB per input. Store only the returned compact JWS outside the trust boundary.
- jose generates a new content key for each general JWE. The encrypted payload
  binds the reference, realm, project, writer and complete recipient set.
  The writer signs the serialized JWE. Size and recipient count remain visible.
- Call await vault.rotate(nextPolicy) with the next consecutive epoch. Live reads and writes in flight or started during rotation fail, even if validation fails.
  Transfer checks run again before dispatch, inbox and withdrawal commits,
  and recovery index export. An append already sent cannot be recalled.
  Its verified receipt is retained so the next flush can skip that item.
  Rotation stops the batch before another dispatch.
  Search views lock immediately. If rotation interrupts a restore after pages
  were saved, retry with the current policy and authorized history access.
  Saved pages remain hidden until the entire index passes verification again.
  Failed rotation leaves the previous policy active. A removed device may retain all previous data.
  Preserve each authenticated historical public policy independently alongside
  the backups. Use open(historicalPolicy, ref, envelope, recoveryPrivateKey)
  for offline recovery. Retain previous recovery keys if those also rotate.

The caller must authenticate policy changes, keep the latest epoch and record
versions across restarts in trusted storage, enforce approval and protect keys.
A stale policy supplied on startup or replay of a valid record with the same
reference cannot be detected by this in-memory library. Do not source policy
or expected references from an untrusted backup. No production data is enabled.

## Offline incremental collection

Run `node --test tests/vault-collector.test.mjs` from the repository root.
The module in src/collector.mjs takes an injected local SQLite database,
a vault, the epoch and signing key, provider, a random stream UUID and a
trusted approval callback. The callback must independently authorize the exact
project, sync space, device (when scoped), source, position, kind and content digest. Default is exclusion.
No transcript directory is opened automatically. No remote sink is configured.

For an explicitly selected append-only JSONL file, scoped collectors support
pollFile(openSelected) and the async iterator watchFile(openSelected,
{signal, intervalMs}). The trusted host must validate the selection and supply
a fresh read-only Node FileHandle on every call. Never accept paths from events.
The collector closes each handle before yielding. Stop on a malformed line,
use a fresh stream UUID after rotation or a rewrite, and dedicate one stream
to one file. No watch starts automatically.

SQLite stores the next line, byte offset, a file identity digest and the digest
of up to 4096 preceding bytes. Each poll reads at most 16 MiB plus one byte
and this boundary window. This detects replacement, shorter files and changes
near the checkpoint. It cannot detect arbitrary in-place rewrites elsewhere.
Use filesystems with stable device, inode and creation time. Protect this
metadata like the event index. Interrupted batches can replay already stored
positions without requesting approval for them again.

For growing JSONL files, pass a lazy iterable of UTF-8 byte chunks to
ingestChunks(chunks, firstLineNumber). Start at a line boundary. Advance the
input byte offset by consumedBytes and use resumeAt for the next line number.
A trailing line without LF stays pending (partial), even when already valid
JSON. Invalid UTF-8 or JSON stops at the affected line (malformed). Lines
are limited to 16 MiB. Keep offsets local and tied to the exact stream.
If the caller loses its offset, replay from the beginning with the same
stream ID to deduplicate already accepted positions.

Pass complete JSONL lines to ingestLines(lines, firstLineNumber) or numbered
events to ingest(seq, event). Scoped JSONL readers require record read access
before opening the iterable. Pass a lazy source to defer file access until then.
Supply attachments separately via ingest. Positions are one-based, immutable and scoped to
a project, provider and stream. Use a new UUID for a rewritten or truncated
source. Reusing a position always counts as a duplicate. Retry incomplete
lines at resumeAt. status() reports missing intervals up to the highest observed
position. Missing trailing records require a separate expected end position.
The local index reveals counts, positions, epochs and kinds. Keep it private.

This prototype accepts Codex event_msg, Claude text messages and explicit
text/plain byte attachments via ingest. Tool payloads, mixed blocks, binary
attachments and recognizable credential patterns are excluded. Exclusions
consume a position without retaining content. Pattern checks cannot reliably
identify arbitrary secrets. Only use reviewed synthetic inputs. No live import.

## Explicit encrypted synchronization

Set syncSpace to a random project-specific UUIDv4 on the trusted policy before
collection. The signed public header now exposes this opaque space, a random
UUIDv4 record ID, kind and epoch. No paths, provider, title or search terms
are needed. Unsynced vaults retain their original envelope format.

Use src/sync.mjs with a local SQLite database, current vault and device key.
Inject a trusted transport request(path, optionalEnvelope) bound to the exact
vault origin. flush() sends only locally verified matching records. pullPage()
validates each object before advancing its durable high-water mark. Retry until
it returns zero. Preserve all versions with the same record ID. Interrupted
requests can be retried without a second copy. Unknown epochs stop ingestion
until a trusted historical policy and keys are available. Do not automatically
accept replacement credentials or policies from the server. The cursor cannot
prove completeness against a malicious or rolled-back relay.

There is no production transport or scheduled upload. For recovery, pass
`{authorizeHistory}` as the second argument to createVault. This trusted local
callback receives the project identity, requested epoch, currentEpoch and
purpose (search, export, upload or pull). Return a trusted historical
`{policy, privateKey}` only when the current user and device have permission
for that operation. Deny by default. A historical upload also requires explicit
permission to share with the old recipient set. Never resolve keys from a
relay response. The ordinary open and seal methods remain current-epoch only.

Search and encrypted export include local collected records before delivery.
An exact envelope appears once even after relay delivery. Legacy records with
no sync space require separate migration. A missing historical grant stops
the operation at the affected epoch. Restore access and retry. A verified
repeat at a later sequence stores only a reference to the original digest.
Conflicting sequences stop the pull and retain the last committed cursor.
Do not resume from an older client after writing duplicate references.
Streaming responses are capped at 32 KiB per page, 4 KiB per receipt and
24 MiB per envelope. In-memory adapters must bound allocation themselves.

Run `node --test tests/vault-recovery.test.mjs` with synthetic inputs.
See [recovery work](https://github.com/organis-labs/organis/issues/33).

## Recovery from an independent backup

A space has a dense receipt log starting at 1. Upload acknowledgements can
skip numbers because of other writers or lost replies. The client retains
acknowledged positions and rejects conflicting feed entries. A gap in an
older local inbox requires recovery into a new database. Preserve the original.
An empty page alone cannot prove that a relay is current.

After flushing and pulling, call `await store.recoveryIndex()`. This checks
local ciphertext, historic export access, upload receipts and coverage of
local envelopes for this space. Protect the resulting ordered digest list
separately from the relay. It exposes the space, length, order and duplicates.
Back up the distinct encrypted objects by digest, the authenticated public
policies and the corresponding recovery keys separately. The index contains
no keys and cannot authenticate itself. Never accept one from the relay.

On a fresh target, pass the trusted index to `await store.restore(index)`.
Use the normal relay adapter to check its prefix, or inject
`backupReader(index, readCiphertext)` as the request function to read an
independent archive. Supply a reader that returns the encrypted string for
one digest. Restore validates the ordered prefix on retries and checks each
distinct stored object again before reporting record and attachment counts.
Verified partial pages remain after failure. Later remote entries are outside
the selected backup. A valid prefix cannot prove there are no newer entries.
Revocation cannot erase previously exported copies.

### Authenticated recovery on a fresh device

For signed restores, use a separate Ed25519 Web Crypto key pair. After
synchronizing all positions, including withdrawal markers, the backup
authority calls `await store.signedRecoveryIndex(privateKey)`. Publish the
returned signature as the current value for this space through an
independent authenticated channel only after the backup is durable. Keep
the private key off the relay. An old signature still authenticates old data.

Configure the receiving `syncStore` with `recoveryTrust: {publicKey, current}`
before the first restore. Pin the public key independently. The synchronous
`current(space)` must return the current signature from trusted local state,
or return null if freshness cannot be established. It runs inside database
transactions, so it must not do I/O or mutate state. Never take its answer
from the supplied backup. Call `await store.restore(signedIndex)`.

The signature covers a version tag, space, position count and the digest of
the ordered list. The receiver rechecks freshness before unlocking. If the
head changes during recovery, use the same signer and a current list that
extends the complete pinned prefix, including any positions not yet fetched.
A signed restore pins the signer and list in the destination database. A
subsequent unsigned restore cannot clear that lock. Key replacement requires
a new isolated recovery database and independent verification.

This API does not distribute trust or prove freshness of the independent
channel. Configure it explicitly on every fresh device. The legacy unsigned
API still accepts externally authenticated lists on an unpinned database.

### Independent confirmation service

The package exports `recoveryAuthority`, `recoveryClient`, `syncStore`,
`backupReader` and `collectionPolicy`. The following calls belong in separate
trusted processes. They do not start a server.

```js
// Independent coordinator with a dedicated SQLite database.
const service = recoveryAuthority({db, space, publicKey, signingKey, allow});
await service.publish(index); // after checking durable object storage

// Recovery device with two independently pinned Ed25519 public keys.
const recoveryTrust = recoveryClient({space, publicKey, authorityKey, exchange, signal});
const request = backupReader(index, readCiphertext);
const store = syncStore({...localOptions, recoveryTrust, request});
await store.restore(index);
```

The archive signer owns the private counterpart of `publicKey`. The coordinator
uses a separate `signingKey` matching `authorityKey`. The synchronous
`allow({space, action, signature})` callback must explicitly approve each
`publish` or `confirm`. Keep publication local to the backup coordinator.
Expose only `service.respond` to approved readers through an authenticated
channel, with independent caller authentication and message size limits.
Implement `exchange({space, nonce}, abortSignal)` to return that response.
Each request reveals a space UUID and a fresh random challenge. Replies
include the current index signature and proof, allowing equality comparisons.
No records, file names, private keys or digest lists are sent for confirmation.

The coordinator persists the signer fingerprint, length, ordered-list hash
and signature. It rejects shorter or divergent publications. Protect this
database independently against rollback. An old copy of both stores or an
unpublished deletion cannot be detected by this protocol. Admission checks
the current signature before restore, before each page is ingested and
before unlocking. The default response deadline is ten seconds. Cancellation
or a failed check during restore leaves the partial data locked. A change
after the last check requires another sync. This is not a live subscription.

Run `node --test tests/vault-withdrawal.test.mjs` for the message-port
rehearsal with independent storage, a closed source and a restarted authority.
No production connection or key provisioning is included.

### Detecting a rolled-back confirmation service

For a new receiver, publish the same signed index to two separate
`recoveryAuthority` instances. Give them separate databases, signing keys,
access controls and backup histories. Wait for both publications before
announcing availability. Retry the same index after a partial publication.
The archive signing key and both confirmation keys must be distinct.

```js
const recoveryTrust = await witnessedRecoveryClient({
  space, publicKey, signal,
  primary: {authorityKey: firstPublicKey, exchange: firstChannel},
  witness: {authorityKey: secondPublicKey, exchange: secondChannel}
});
const request = backupReader(index, readCiphertext);
await syncStore({...localOptions, recoveryTrust, request}).restore(index);
```

Both services must confirm the same current signature using separate
challenges at each check. Losing either service stops the restore. A valid
signed restore attempt pins all three keys before contacting the services.
On an empty receiver, initial disagreement leaves the database locked even
after restarting. Reconcile the services and retry with the original keys.
A single-service retry cannot clear the lock. Use a fresh isolated target
when changing key sets. The caller must configure this mode independently
on each new device. It cannot detect simultaneous rollback of both services
and a fresh receiver, or a deletion neither service has recorded.

## Per-version withdrawal

Use `store.withdraw(digest, {epoch, signingKey})` for an authenticated inbox
version. The trusted caller must grant tombstone read/send rights and supply
a synchronous `authorizeDeletion({space,target,epoch,action})` policy. Check
the exact target digest, writer epoch and operation (create, upload, pull or
export). Require explicit local approval for creation. The encrypted, signed
marker is queued locally. Run flush and pull on authorized devices. A peer
that rejects the marker must reconcile policy before advancing its cursor.

The marker covers one ciphertext digest. Repeated receipts for that same
version are hidden from search and ordinary export. A newly sealed version
has a new digest. Attachment versions must be withdrawn individually.
Local views using the same database file in one process are locked on
withdrawal. Other processes check the persisted revision on subsequent
operations. Do not rely on this to retract text that was already displayed.

Restore pins its ordered list before writing the first object. A failed
restore locks ordinary search, export, uploads and incremental pulls in that
space across restarts. Resume with the same list and correct access. Restore
counts exclude withdrawn versions and include a tombstone count when present.
Use an isolated database for recovery. Preserve the source until verified.

This is logical deletion. The append-only archive and backups retain original
ciphertext. Protect them as sensitive data. Old backups on a fresh device
cannot know about later withdrawals. Obtain a current independently trusted
index including all markers before exposing restored content. Old clients
that ignore the visibility tables must not open an upgraded database.

## Local search and lock

src/search.mjs provides a main-process search controller for a trusted list
of spaces. It opens only the selected space, checks authenticated records in
memory and returns at most 50 snippets through the supplied render callback.
Attachments are excluded. There is no query history, plaintext index or
notification preview. The idle timer defaults to one minute and cannot exceed
five. In-flight requests cannot republish after lock or revocation. Export
requires a fresh authentication and returns the selected space's encrypted
envelopes only. Treat the database and the render callback as trusted. Lock
clears the view and drops references, not copies already made or OS snapshots.

attachMacSearch accepts Electron power events and Touch ID APIs. It has no
password fallback. Test with node --test tests/vault-search.test.mjs and
node_modules/.bin/electron tests/vault-desktop-smoke.cjs from the repo root.
The smoke uses a temporary profile, synthetic records, simulated power events
and simulated authentication. It exercises apps/desktop/vault-view.js in a
hidden Electron window. No credentials or live vault have been connected to
the ordinary application startup path.

### Local collection policy preview

Create a policy inside the trusted process with `collectionPolicy` from
`src/collection-policy.mjs`. Bind it to the realm, logical project, device
and sync space. Pass the handle to the collector and sync store and return
it alongside the vault and private key from search acquisition. Grant
`read`, `send` and `execute` independently for each of `record` and
`attachment`. Execution is never triggered by this API. Collection still
requires the approval callback. Review pending items before enabling send.

Revocation invalidates the handle. Reopen with a fresh trusted decision.
SQLite remembers the local scope to prevent accidental fallback to legacy
mode. The marker cannot authenticate a user or protect a modified database.
Legacy unbound spaces still need an explicit policy before adoption.
Run `node --test tests/vault-collector-policy.test.mjs` with synthetic data.

### Desktop selection integration

The main-process adapter in apps/desktop/vault-source.cjs accepts a trusted
scoped reader and a parent window. It checks access before selection, pins
one canonical single-link JSONL file and rechecks the open handle on every
poll. Closing the window cancels pending writes. The consumer must close the
iterator when leaving the view and revoke the policy on lock or sign-out.
The adapter does not provision keys, grant approval, register renderer IPC
or start a watch in the shipped app. Exercise the integration from the root
with node_modules/.bin/electron tests/vault-desktop-smoke.cjs. This uses a
hidden window, temporary profile, simulated selection and synthetic records.

For native per-line consent, use watchApprovedTranscript with the trusted
collector factory, options containing a dedicated record-read-only policy,
a parent BrowserWindow and Electron powerMonitor. This consumes the policy.
Stop leaves the line retryable. Skip consumes the position without retaining
content. Encrypt queues one approved record. An independently authorized
sender is required for any later transfer. The dialog displays scope and
digest metadata, never the message body or file path. Use opaque IDs.

Close the iterator and abort its signal on sign-out or view disposal. Window
closure, lock, suspend, user resignation, shutdown and policy revocation
invalidate outstanding decisions. The synthetic smoke simulates dialogs
and power events. It does not verify OS event delivery or provision keys.

The desktop build bundles the local collection entry and its dependencies in
`Resources/vault/collection.mjs` with the jose license. In the main process,
call `await loadLocalCollection()` to obtain the factory. Supply a trusted
project with its current public recipients, recovery key, writer and epoch,
plus the approved device ID, stream UUID, provider, DB and non-exportable
Ed25519 signing handle. The factory verifies that the handle matches the
writer before any file picker opens. Pass the resulting collector and options
to `watchApprovedTranscript`. Never accept that configuration from a renderer.

Run `node scripts/build.mjs --verify-only --app desktop` to exercise the
packaged entry with temporary keys and a synthetic transcript. The check
requires one locally queued envelope readable by both authorized recipients
and rejects a late second approval after a simulated lock. The normal startup
path does not collect data. Key provisioning and user-facing enrollment remain
separate work.

### Desktop writer enrollment

`apps/desktop/vault-writer.cjs` exposes a single-use main-process controller.
Provide two private SQLite databases, a parent window, an independent synchronous
`current(request)` authorization check and an authorized project policy.
By default Electron asks for confirmation before registration, unlocking
or revocation. Cancel is the default. An injected `approve(request)`
replaces the dialog and must come from the trusted host.
Pass the queue as `db` and a dedicated, independently managed SQLite
connection as `writerDb`. Never restore the latter from queue backups.
The writer store retains local revocations and the highest enrolled generation
per realm, project, space and device. Legacy queues with writer tables need
explicit reconciliation with trusted policy before use. No keys are copied.
The host must independently reject stale grants if both stores are rolled
back or the writer store is lost. Use private files and a single main-process
owner for both connections. In-memory connections are for tests only.

Use a separate controller for each action and call `close()` on sign-out,
policy withdrawal or abandonment. Do not expose the controller over IPC.

- `enroll` requires a trusted project and device identity, current epoch,
  device recipient keys and a separate recovery public key. It creates a
  writer, wraps its private material using Electron async safeStorage and
  returns only the public key. The protected writer and its local public
  key pin commit together. An independently supplied writer must match.
  An old slot without a pin requires reconciliation. Never infer a pin
  from an untrusted message or replace an unrecognized key.
  Duplicate enrollment does not overwrite the existing slot.
- `watch` requires the pinned writer, original scope and recipients, a
  provider and an independently allocated stream UUID. The signing key is
  imported as non-exportable. Storage rotation replaces only the same
  wrapped record. A locked view or changed authorization stops collection.
  A provider's file contents cannot supply a grant.
- `revoke` disables that local writer generation without unlocking its key.
  Active readers recheck the pin during collection. Revocation alone cannot
  recall messages, revoke access on other devices or detect DB rollback.
  Retain the authoritative epoch and revocations outside the queue database.
  Use a new authorized epoch for replacement.
- Safe storage must be available to enroll or open a writer. Linux plaintext or unknown backends
  are refused. A wrapped signing key is not a hardware-bound key. Temporary
  export during enrollment and unwrapping involve JS strings that cannot
  be reliably erased. Do not log these values. The host still needs a trusted
  policy store, key recovery procedure and a normal application entry point.

The packaged smoke uses a temporary storage double, not a real OS keychain.
Run `node --test tests/vault-writer.test.mjs` for restart and denial cases.

### Device eligibility for Desktop collection

In the trusted main process, use the runtime's `collectionGrant` as the
writer's synchronous `current` callback after authorizing an exact action.
Give it the independent fleet connection, authenticated controller ID,
device ID and pairing generation, a logout/withdrawal AbortSignal, and the
approved project. For open, provide the enrolled public writer, provider
and stream. The pairing generation and the project's key epoch are separate.
Every check requires a paired agent in the original generation. Neither
pairing nor reported permissions alone authorize history access. An
execution-only device is ineligible even when paired. Local revocation
must remain available through separate trusted confirmation after retirement.

The packaged fixture exercises this path. A normal login still needs to
supply authenticated policy, cancellation and trusted project keys. Never
derive them from a queue snapshot, an observer report or a renderer request.

Pass the returned function directly as `current` so the writer subscribes
to its withdrawal signal. Abort it on logout or loss of authorization.
This ends dialog waits and idle polling without waiting for the next read.
An OS file picker may remain visible. Late results are ignored. In-flight
OS operations may finish, but the session cannot resume from their result.
A change made by another fleet connection is detected at the next grant
check unless the host also signals withdrawal.

### Desktop status and interruption

The header shows the current collection lifecycle. The Stop collection
button cancels an active main-process writer, including while waiting on
approval. It does not revoke the device or remove already encrypted records.
Closing the window, navigating away or losing its renderer also stops the
session. The bridge exposes lifecycle status, change notifications without
payloads, and stop. Only the trusted main process can run an authorized
writer. Normal startup remains idle until authenticated provisioning is
connected. The packaged smoke uses a synthetic session and clicks the real
renderer button during a pending message decision.

### Registered checkouts

Use `ProjectRegistry.authorizeCollection` in the main process to bind a
writer to a registration, checkout ID and device generation. Keep this
registry open for the session. Supply the authorized input, operation
(`enroll` or `open`), an absolute expiry in Unix milliseconds, a logout
signal and the authenticated host's synchronous `authorize` function.
Use short sessions within the platform timer range. The host must compare
the complete scope, including recipient digest and writer, with its trusted
policy. Pass the resulting callback directly to the writer. The callback
rechecks the checkout link and physical directory, device eligibility and
authorization before use. Closing the registry or reaching the deadline
cancels pending prompts. This entry point does not log a user in or grant
access based on registration alone. Do not expose it as a renderer method.

The registry also requires an independently pinned P-256 public CryptoKey
(`approverKey`) and a trusted `requestApproval(challenge, signal)` transport.
Verify the approver's pairing and current policy separately. Never take
the verification key from the response. The approver reviews the exact
scope and signs the UTF-8 bytes of JSON.stringify(challenge) in the supplied
field order using ECDSA with SHA-256. Return only a 64-byte Uint8Array
(raw r followed by s). Preserve the original bytes across transports.
The challenge includes a new random nonce for every attempt. Only an
outstanding request accepts its own response. Reopening after cancellation,
restart or failure requires a new approval. The writer claims the returned
callback once. This is separate from consent for each individual message.

The packaged fixture signs with an ephemeral test key. It does not access
a paired phone, validate a biometric gesture or provision a production key.

Before issuing a challenge, the trusted controller must call
`pairCollectionApprover` once for the paired agent's checkout and generation.
Compare the SHA-256 fingerprint of the P-256 public key (DER SPKI, lowercase
hex) over a separate authenticated channel. Pass that verified value as
`expectedFingerprint`. Computing both inputs from an untrusted response
would not authenticate the approver. Registration refuses overwrites.
The project registry stores a fingerprint, never the approval private key.

For a lost approver, `revokeCollectionApprover(realmId,fingerprint)` blocks
that fingerprint across the realm in this registry, including future device
generations. It works after unlinking a checkout. Signal withdrawal to active
sessions immediately. Without a signal the next authorization check sees
the revocation. A replacement requires a newly paired generation and a
separately verified key. Propagating revocation to other registries and
detecting rollback of this registry require an independent authority.

### Delivering a loss notice

Provision each registry with the realm's separate Ed25519 revocation public
key via `pinCollectionRevoker`. Check its DER SPKI SHA-256 fingerprint out of
band. The pin cannot be overwritten. Keep the private key at the issuing
authority. Never distribute it to readers. After recording local loss,
the authority can call `exportCollectionLoss` with its non-exportable key.
Deliver the resulting string over an authenticated confidential channel
to `importCollectionLoss` with the independently selected destination realm.
Only the version, realm, approver fingerprint and signature travel. These
identifiers are sensitive. Keep notices out of logs and repository files.

Delivery only adds a denial. Duplicates are harmless and no ordering is
required. An import on the session's registry object interrupts pending
consent. Other connections see the durable denial on their next check.
This API does not provide automatic delivery, offline freshness, authority
rotation or recovery from a rollback of the destination's entire registry.

### Checking status on reconnect

Registry authorization requires a trusted `requestStatus(query, signal)`
transport before and after the approver signs. The issuing service must
authenticate the caller and independently select the realm before calling
`answerCollectionStatus`. Only the authority holds the non-exportable
signing key. Protect the request and response in transit. The loopback
test uses HTTP solely for synthetic traffic on the local host.

Each query contains the protocol version, realm, approver fingerprint and
fresh random nonce. An affirmative signature is valid for that query only.
A signed loss is persisted even when received during approval. Missing,
unknown, invalid, timed out or replayed status responses cannot authorize
a session. Each status request has a ten-second ceiling and is also bound
to the caller's deadline. No offline positive cache is used. After the writer
claims the grant it checks status again every 30 seconds by default,
including while waiting for consent or new lines. Only one request runs
at a time. A failed check ends the session. Stop cancels pending checks.
The maximum age accepted for a previous check is the configured interval
plus the ten-second request allowance. A grant left unclaimed for one
interval must be issued again. This allows a delay between remote loss
and local detection. For immediate interruption also deliver a signed
loss notice or signal local cancellation. A trusted service with current records is
required to prevent an authority rollback from returning stale decisions.

### Local activity during a recovery rehearsal

The vault prototype accepts an optional in-memory monitor. Create a fresh
`vaultOperations({space, realmId, logicalProjectId})` from `src/operations.mjs`
for each trusted account session and single project. Pass it as `operations`
to the corresponding search and sync controllers. Drop it at sign-out.
Only share a handle within one trusted session. It is not a credential.

The search view receives a snapshot on unlock and search. Lock clears the
view. The host can read `operations.snapshot()` during a failed restore even
when search must remain locked. No history is saved. An unobserved operation
has a null result. Durations use a monotonic clock. Upload timing covers one
envelope from validation through receipt commit, excluding time spent waiting
in the queue. Recovery timing covers a single restore call. If attempts
overlap, only the latest started attempt can set the displayed result.

An absent archive object is recorded separately from other recovery failures.
The number of affected attempts remains visible after a successful retry.
Authentication counts cover search unlock and encrypted export only. The
adapter must return literal true to approve, false to deny or the exported
`cancelledApproval` symbol for explicit cancellation. Exceptions, including
ambiguous native authentication errors, count as unavailable. Superseded
answers are discarded. Approval does not establish successful data access.

Run the [synthetic drill](../../docs/recovery-drill.md) for an example with
separate source and target monitors. Normal application startup does not
enable this prototype or connect a remote store.

To measure waiting time across restarts, the trusted host must explicitly set
`trackQueueTime: true` on the collector for a synced space. This is off by
default. Enabling it stores the space identifier, ciphertext digest and local
enqueue timestamp in SQLite alongside each newly approved item. No time is
stored for skipped inputs. Retrying a duplicate does not reset the clock.
A committed upload receipt or withdrawal removes the pending timestamp even
when the sync controller has no monitor. Turning off future measurements
does not erase timestamps for items already waiting.

A successful monitored upload reports `queueMs` separately from `durationMs`.
The wait ends when the successful attempt starts, so previous failed attempts
count towards the wait. The wait uses wall time across restarts. Missing or
future timestamps yield null, and clock changes can skew the measurement.
The interval is diagnostic only. Never use it for grant validity or expiry.
